import "server-only";

import sharp from "sharp";

import type { GenerationProvider, ProviderGenerationRequest, ProviderPollRequest, ProviderPollResult, ProviderSubmission } from "@/providers/types";
import {
    FENRIR_DURATIONS, FENRIR_FPS, FENRIR_MAX_PROMPT, FENRIR_RATIOS, FENRIR_RESOLUTIONS, FENRIR_VIDEO_ENDPOINT,
    isFenrirVideoModel, type FenrirVideoModel,
} from "@/server/catalog/fenrir";
import { createProviderTransport, invalidProviderResponse, providerHttpError, providerObject, ProviderRequestError } from "@/server/providers/request-error";

const TASK_ID = /^video_gen_[A-Za-z0-9_-]{1,120}$/;
type Json = Record<string, unknown>;
interface Operation { version: 1; taskId: string; model: FenrirVideoModel; }
interface Options { apiKey?: string; fetcher: typeof fetch }

const fail = (suffix: string): never => { throw new ProviderRequestError(`ERR_FENRIR_${suffix}`); };
const FRAME_SLOTS = new Set(["first_frame", "reference_images"]);
const MAX_REFERENCE_IMAGES = 9;

/**
 * The endpoint takes frames as uploaded files and ignores image links. `media.images` mirrors the same
 * slot, so that mirror is not treated as a second input family.
 */
function frame(media: { slots?: Record<string, string[]> }, id: "first_frame"): string | undefined {
    const urls = media.slots?.[id] ?? [];
    if (!urls.length) return undefined;
    if (urls.length > 1) fail("FRAME_COUNT");
    return publicUrl(urls[0]);
}

/** Reference images travel one part each, so every URL is validated before a billable submit. */
function referenceImages(media: { slots?: Record<string, string[]> }): string[] {
    const urls = media.slots?.reference_images ?? [];
    if (urls.length > MAX_REFERENCE_IMAGES) fail("REFERENCE_COUNT");
    return urls.map(publicUrl);
}

function publicUrl(value: string): string {
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== "https:" || parsed.username || parsed.password) fail("FRAME_URL");
        return parsed.href;
    } catch { return fail("FRAME_URL"); }
}

const MAX_FRAME_BYTES = 30 * 1024 * 1024;

/** The endpoint adopts the frame's own ratio; cropping to the studio choice keeps the output ratio predictable. */
export async function fitFrame(data: Uint8Array, ratio: string): Promise<Uint8Array> {
    const [width, height] = ratio.split(":").map(Number);
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return fail("ASPECT_RATIO");
    // 1280 on the long edge keeps the frame inside the documented pixel range without upscaling.
    const scale = 1280 / Math.max(width, height);
    try {
        // Copy into a Buffer of this realm: a value crossing from another context fails the native binding.
        const source = Buffer.from(Uint8Array.prototype.slice.call(data));
        return new Uint8Array(await sharp(source, { failOn: "error" })
            .resize({ width: Math.round(width * scale), height: Math.round(height * scale), fit: "cover", position: "centre" })
            .jpeg({ quality: 92 })
            .toBuffer());
    } catch { return fail("FRAME_UNREADABLE"); }
}

/** Reads an uploaded image for the multipart part, bounded so a stalled host cannot hold the submission. */
async function framePart(response: Response, transport: { classify(error: unknown): ProviderRequestError }): Promise<Uint8Array> {
    try {
        if (!response.ok) { await response.body?.cancel(); return fail("FRAME_FETCH"); }
        const declared = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
        if (declared && !declared.startsWith("image/")) { await response.body?.cancel(); return fail("FRAME_FETCH"); }
        const length = Number(response.headers.get("content-length"));
        if (Number.isFinite(length) && length > MAX_FRAME_BYTES) { await response.body?.cancel(); return fail("FRAME_TOO_LARGE"); }
        const data = new Uint8Array(await response.arrayBuffer());
        if (!data.byteLength || data.byteLength > MAX_FRAME_BYTES) return fail("FRAME_TOO_LARGE");
        return data;
    } catch (error) { throw transport.classify(error); }
}

function fenrirModel(id: string): FenrirVideoModel {
    if (!isFenrirVideoModel(id)) return fail("UNSUPPORTED_MODEL");
    return id;
}

export type FenrirSubmission = Json | FormData;

/** Fenrir validates few fields, so every control is checked here before a billable POST. */
export async function buildFenrirSubmission(request: ProviderGenerationRequest): Promise<{ body: FenrirSubmission; model: FenrirVideoModel; frame?: string; ratio?: string; references?: string[] }> {
    if (request.mediaType !== "video") fail("UNSUPPORTED_MEDIA_TYPE");
    const model = fenrirModel(request.providerModelId);
    const { params, media } = request;
    const prompt = params.prompt?.trim();
    if (!prompt || [...prompt].length > FENRIR_MAX_PROMPT) fail("PROMPT");
    const firstFrame = frame(media, "first_frame");
    const references = referenceImages(media);
    // The endpoint answers 400 "not supported by 'minimax/minimax-h3-turbo'" after the files are uploaded.
    if (references.length && model !== "minimax/minimax-h3") fail("REFERENCE_UNSUPPORTED");
    // The single input_reference covers the first frame; a last frame has no field on this endpoint.
    if ((media.slots?.last_frame ?? []).length) fail("UNSUPPORTED_MEDIA");
    const incomingMedia = Object.entries(media.slots ?? {}).some(([id, urls]) => !FRAME_SLOTS.has(id) && Array.isArray(urls) && urls.length > 0)
        || Object.entries(media.images ?? {}).some(([id, url]) => Boolean(url) && !FRAME_SLOTS.has(id))
        || Boolean(media.video) || Boolean(media.audio) || Boolean(media.elements?.length);
    if (incomingMedia) fail("UNSUPPORTED_MEDIA");
    if (params.negative_prompt || params.seed !== undefined || params.generate_audio !== undefined || params.size || params.width !== undefined || params.height !== undefined || params.cfg_scale !== undefined || params.style || params.shot_type || params.expand_prompt !== undefined) fail("UNSUPPORTED_PARAMETER");
    const values = params.field_values ?? {};
    if (Object.keys(values).length) fail("UNSUPPORTED_PARAMETER");
    const body: Json = { model, prompt };
    const duration = params.duration === undefined ? FENRIR_DURATIONS[0] : Number(params.duration);
    if (!Number.isSafeInteger(duration) || !FENRIR_DURATIONS.includes(duration)) fail("DURATION");
    body.seconds = duration;
    if (params.aspect_ratio) {
        if (!(FENRIR_RATIOS as readonly string[]).includes(params.aspect_ratio)) fail("ASPECT_RATIO");
        // The endpoint wants an explicit ratio for both text and image jobs.
        body.aspect_ratio = params.aspect_ratio;
    }
    if (params.resolution) {
        if (!(FENRIR_RESOLUTIONS as readonly string[]).includes(params.resolution)) fail("RESOLUTION");
        body.resolution = params.resolution;
    }
    body.fps = FENRIR_FPS;
    // Images cannot be linked: they arrive as file parts beside the extra_params that select the mode.
    if (!firstFrame && !references.length) return { body, model };
    if (firstFrame && references.length) fail("UNSUPPORTED_MEDIA");
    const form = new FormData();
    for (const [key, value] of Object.entries(body)) form.append(key, String(value));
    if (firstFrame) {
        form.append("extra_params", JSON.stringify({ task: "fl2va" }));
        return { body: form, model, frame: firstFrame, ratio: body.aspect_ratio as string | undefined };
    }
    form.append("extra_params", JSON.stringify({ task: "ref2va" }));
    return { body: form, model, references };
}

function operation(value: unknown, model: string): Operation {
    const op = providerObject(value, "FENRIR", "poll");
    if (op.version !== 1 || typeof op.taskId !== "string" || !TASK_ID.test(op.taskId) || op.model !== model || !isFenrirVideoModel(model)) fail("OPERATION");
    return op as unknown as Operation;
}

function taskError(): ProviderRequestError {
    return new ProviderRequestError("ERR_FENRIR_TASK_FAILED");
}

const MAX_OUTPUT_BYTES = 200 * 1024 * 1024;

/** The content route requires the API key, so relaying it to the browser is not an option. */
async function downloadOutput(taskId: string, key: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<{ data: Uint8Array; mimeType: string }> {
    const transport = createProviderTransport("FENRIR", "poll", signal, fetcher);
    try {
        const response = await transport.fetch(`${FENRIR_VIDEO_ENDPOINT}/${encodeURIComponent(taskId)}/content`, {
            cache: "no-store",
            headers: { Authorization: `Bearer ${key}`, Accept: "video/*" },
        });
        if (!response.ok) { await response.body?.cancel(); throw providerHttpError("FENRIR", "poll", response.status, response.headers.get("retry-after")); }
        const declared = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
        if (declared && !declared.startsWith("video/")) { await response.body?.cancel(); throw invalidProviderResponse("FENRIR", "poll"); }
        const length = Number(response.headers.get("content-length"));
        if (Number.isFinite(length) && length > MAX_OUTPUT_BYTES) { await response.body?.cancel(); throw invalidProviderResponse("FENRIR", "poll"); }
        const data = new Uint8Array(await response.arrayBuffer());
        if (!data.byteLength || data.byteLength > MAX_OUTPUT_BYTES) throw invalidProviderResponse("FENRIR", "poll");
        return { data, mimeType: declared || "video/mp4" };
    } catch (error) { throw transport.classify(error); }
}

export class FenrirProvider implements GenerationProvider {
    readonly id = "fenrir" as const;
    constructor(private readonly options: Partial<Options> = {}) {}

    private config(override?: string): string {
        const key = override ?? this.options.apiKey ?? process.env.FENRIR_API_KEY;
        if (!key?.trim()) return fail("NOT_CONFIGURED");
        return key;
    }

    private async request(path: string, phase: "submit" | "poll", signal: AbortSignal | undefined, secret: string | undefined, body?: FenrirSubmission, bytes?: { url?: string; signal?: AbortSignal; ratio?: string; references?: string[] }): Promise<Json> {
        const key = this.config(secret);
        const transport = createProviderTransport("FENRIR", phase, signal, this.options.fetcher);
        transport.assertActive();
        try {
            // A FormData body must reach fetch untouched: the runtime sets its multipart boundary.
            const payload = body instanceof FormData ? body : body ? JSON.stringify(body) : undefined;
            if (body instanceof FormData && bytes?.url) {
                const response = await transport.fetch(bytes.url, { cache: "no-store", signal: bytes.signal });
                const data = await framePart(response, transport);
                // The studio ratio wins: the frame is cropped to it so the provider cannot adopt the image's own ratio.
                const fitted = bytes.ratio ? await fitFrame(data, bytes.ratio) : data;
                body.append("input_reference", new File([fitted as BlobPart], "frame.jpg", { type: "image/jpeg" }));
            }
            if (body instanceof FormData && bytes?.references?.length) {
                for (const url of bytes.references) {
                    const response = await transport.fetch(url, { cache: "no-store", signal: bytes.signal });
                    const data = await framePart(response, transport);
                    body.append("input_references", new File([data as BlobPart], "reference.jpg", { type: "image/jpeg" }));
                }
            }
            const response = await transport.fetch(`${FENRIR_VIDEO_ENDPOINT}${path}`, {
                method: payload ? "POST" : "GET",
                cache: "no-store",
                headers: body instanceof FormData
                    ? { Authorization: `Bearer ${key}`, Accept: "application/json" }
                    : { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
                ...(payload ? { body: payload } : {}),
            });
            if (!response.ok) {
                await response.body?.cancel();
                // Submission errors up to 4xx are definitive: the task was not created.
                throw providerHttpError("FENRIR", phase, response.status, response.headers.get("retry-after"));
            }
            let result: unknown;
            try { result = await response.json(); } catch { throw invalidProviderResponse("FENRIR", phase); }
            return providerObject(result, "FENRIR", phase);
        } catch (error) { throw transport.classify(error); }
    }

    async submit(request: ProviderGenerationRequest): Promise<ProviderSubmission> {
        if (request.signal?.aborted) fail("ABORTED");
        const { body, model, frame, ratio, references } = await buildFenrirSubmission(request);
        const response = await this.request("", "submit", request.signal, request.connection?.secret, body, frame ? { url: frame, signal: request.signal, ratio } : references ? { signal: request.signal, references } : undefined);
        if (typeof response.id !== "string" || !TASK_ID.test(response.id) || response.object !== "video" || response.model !== model || !["queued", "in_progress", "completed", "failed"].includes(String(response.status))) throw invalidProviderResponse("FENRIR", "submit");
        const op: Operation = { version: 1, taskId: response.id, model };
        if (response.status === "failed") throw taskError();
        return { status: "CREATED", operation: op, providerTaskId: response.id };
    }

    async poll(request: ProviderPollRequest): Promise<ProviderPollResult> {
        const op = operation(request.operation, request.providerModelId);
        const result = await this.request(`/${encodeURIComponent(op.taskId)}`, "poll", request.signal, request.connection?.secret);
        if (result.id !== op.taskId || result.object !== "video" || result.model !== op.model) fail("TASK_IDENTITY");
        const status = String(result.status);
        if (status === "failed" || status === "error") return { status: "FAILED", error: "ERR_FENRIR_TASK_FAILED", operation: op };
        if (status === "queued" || status === "in_progress") return { status: "IN_PROGRESS", operation: op };
        if (status !== "completed") fail("STATUS");
        const key = this.config(request.connection?.secret);
        return { status: "COMPLETED", operation: op, assets: [await downloadOutput(op.taskId, key, request.signal, this.options.fetcher ?? fetch)] };
    }
}