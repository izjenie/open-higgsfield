import "server-only";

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

function fenrirModel(id: string): FenrirVideoModel {
    if (!isFenrirVideoModel(id)) return fail("UNSUPPORTED_MODEL");
    return id;
}

/** Fenrir validates few fields, so every control is checked here before a billable POST. */
export function buildFenrirRequest(request: ProviderGenerationRequest): { body: Json; model: FenrirVideoModel } {
    if (request.mediaType !== "video") fail("UNSUPPORTED_MEDIA_TYPE");
    const model = fenrirModel(request.providerModelId);
    const { params, media } = request;
    const prompt = params.prompt?.trim();
    if (!prompt || [...prompt].length > FENRIR_MAX_PROMPT) fail("PROMPT");
    // Text-to-video only: reference frames, video and audio inputs are not part of the reviewed contract.
    const incomingMedia = Object.values(media.slots ?? {}).some(urls => Array.isArray(urls) && urls.length > 0)
        || Object.values(media.images ?? {}).some(Boolean) || Boolean(media.video) || Boolean(media.audio) || Boolean(media.elements?.length);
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
        body.aspect_ratio = params.aspect_ratio;
    }
    if (params.resolution) {
        if (!(FENRIR_RESOLUTIONS as readonly string[]).includes(params.resolution)) fail("RESOLUTION");
        body.resolution = params.resolution;
    }
    body.fps = FENRIR_FPS;
    return { body, model };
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

    private async request(path: string, phase: "submit" | "poll", signal: AbortSignal | undefined, secret: string | undefined, body?: Json): Promise<Json> {
        const key = this.config(secret);
        const transport = createProviderTransport("FENRIR", phase, signal, this.options.fetcher);
        transport.assertActive();
        try {
            const response = await transport.fetch(`${FENRIR_VIDEO_ENDPOINT}${path}`, {
                method: body ? "POST" : "GET",
                cache: "no-store",
                headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
                ...(body ? { body: JSON.stringify(body) } : {}),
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
        const { body, model } = buildFenrirRequest(request);
        const response = await this.request("", "submit", request.signal, request.connection?.secret, body);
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