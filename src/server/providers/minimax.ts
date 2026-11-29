import "server-only";

import type { GenerationProvider, ProviderGenerationRequest, ProviderId, ProviderPollRequest, ProviderPollResult, ProviderSubmission } from "@/providers/types";
import {
    MINIMAX_API_ORIGIN, MINIMAX_IMAGE_MODEL, MINIMAX_MAX_IMAGE_REFS, MINIMAX_MAX_MIXED_FILES, MINIMAX_MAX_PROMPT,
    MINIMAX_MAX_REFERENCE_AUDIOS, MINIMAX_MAX_REFERENCE_VIDEOS, MINIMAX_MAX_VIDEO_IMAGES, MINIMAX_VIDEO_CREATE,
    MINIMAX_VIDEO_DURATIONS, MINIMAX_VIDEO_ORIGIN, MINIMAX_VIDEO_QUERY, isMinimaxVideoModel,
} from "@/server/catalog/minimax";
import { createProviderTransport, invalidProviderResponse, providerHttpError, providerObject, ProviderRequestError } from "@/server/providers/request-error";

const TASK_ID = /^[A-Za-z0-9_-]{1,120}$/;
const SIZE = /^[1-9][0-9]{1,4}x[1-9][0-9]{1,4}$/;
type Json = Record<string, unknown>;
interface Options { apiKey?: string; fetcher: typeof fetch }

const fail = (suffix: string): never => { throw new ProviderRequestError(`ERR_MINIMAX_${suffix}`); };

interface ImagePlan { path: string; body: Json }

/** Images are one synchronous call: text-to-image without references, an edit with them. */
export function buildMinimaxImageRequest(request: ProviderGenerationRequest): ImagePlan {
    if (request.mediaType !== "image") fail("UNSUPPORTED_MEDIA_TYPE");
    if (request.providerModelId !== MINIMAX_IMAGE_MODEL) fail("UNSUPPORTED_MODEL");
    const prompt = request.params.prompt?.trim();
    if (!prompt || [...prompt].length > MINIMAX_MAX_PROMPT) fail("PROMPT");
    const fields = request.params.field_values ?? {};
    const references = Object.values(request.media.slots ?? {}).flat().filter(Boolean);
    if (references.length > MINIMAX_MAX_IMAGE_REFS) fail("REFERENCE_COUNT");
    for (const url of references) if (!/^https:\/\//.test(url)) fail("REFERENCE_URL");

    const size = typeof request.params.size === "string" ? request.params.size.trim() : "";
    const area = typeof fields.area === "string" ? fields.area : undefined;
    const rawRatio = request.params.aspect_ratio as unknown;
    // The capability layer stores aspect ratio as a [label, value] pair.
    const ratio = Array.isArray(rawRatio) ? String(rawRatio[1] ?? rawRatio[0] ?? "") || undefined
        : typeof rawRatio === "string" ? rawRatio : undefined;
    // The API answers 400 when a pixel size and a ratio or area arrive together.
    const explicitSize = size && size !== "auto";
    if (size === "auto" && (area || ratio)) fail("SIZE_CONFLICT");
    if (explicitSize && (area || ratio)) fail("SIZE_CONFLICT");
    if (explicitSize && !SIZE.test(size)) fail("SIZE");

    const body: Json = { model: MINIMAX_IMAGE_MODEL, prompt };
    if (references.length) body.images = references.map(url => ({ image_url: url }));
    if (size && size !== "auto") body.size = size;
    else if (size === "auto") body.size = "auto";
    if (ratio) body.aspect_ratio = ratio;
    if (!size && area) body.area = area;
    else if (size === "auto" && area) body.area = area;
    const count = Number(fields.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > 10) fail("COUNT");
    body.n = count;
    const format = typeof fields.output_format === "string" ? fields.output_format : "jpeg";
    body.output_format = format;
    body.response_format = "url";
    return { path: `/v1/images/${references.length ? "edits" : "generations"}`, body };
}

const FRAME_ROLES = new Set(["first_frame", "last_frame"]);
const REFERENCE_ROLES: Record<string, "reference_image" | "reference_video" | "reference_audio"> = {
    reference_images: "reference_image", reference_videos: "reference_video", reference_audios: "reference_audio",
};
const MAX_REFERENCE = { reference_images: MINIMAX_MAX_VIDEO_IMAGES, reference_videos: MINIMAX_MAX_REFERENCE_VIDEOS, reference_audios: MINIMAX_MAX_REFERENCE_AUDIOS };

/** Video is one `content[]`; frame roles and reference roles are different modes and cannot mix. */
export function buildMinimaxVideoRequest(request: ProviderGenerationRequest): { body: Json } {
    if (request.mediaType !== "video") fail("UNSUPPORTED_MEDIA_TYPE");
    if (!isMinimaxVideoModel(request.providerModelId)) fail("UNSUPPORTED_MODEL");
    const prompt = request.params.prompt?.trim();
    if (!prompt || [...prompt].length > MINIMAX_MAX_PROMPT) fail("PROMPT");
    const duration = Number(request.params.duration ?? MINIMAX_VIDEO_DURATIONS[0]);
    if (!Number.isSafeInteger(duration) || !MINIMAX_VIDEO_DURATIONS.includes(duration)) fail("DURATION");
    const slots = request.media.slots ?? {};
    const frames = [...FRAME_ROLES].flatMap(id => (slots[id] ?? []).map(url => ({ url, role: id })));
    const references = Object.entries(REFERENCE_ROLES).flatMap(([id, role]) => {
        const urls = slots[id] ?? [];
        if (urls.length > MAX_REFERENCE[id as keyof typeof MAX_REFERENCE]) fail("REFERENCE_COUNT");
        return urls.map(url => ({ url, role }));
    });
    if (frames.length && references.length) fail("ROLE_MIXED");
    if (frames.length > 2) fail("FRAME_COUNT");
    if (references.length > MINIMAX_MAX_MIXED_FILES) fail("REFERENCE_COUNT");
    for (const item of [...frames, ...references]) if (!/^https:\/\//.test(item.url)) fail("REFERENCE_URL");

    const content: Json[] = [{ type: "text", text: prompt }];
    for (const item of frames) content.push({ type: "image_url", image_url: { url: item.url }, role: item.role });
    for (const item of references) {
        const type = item.role === "reference_video" ? "video_url" : item.role === "reference_audio" ? "audio_url" : "image_url";
        content.push({ type, [type]: { url: item.url }, role: item.role });
    }
    const fields = request.params.field_values ?? {};
    const rawRatio = request.params.aspect_ratio as unknown;
    const requested = Array.isArray(rawRatio) ? String(rawRatio[1] ?? rawRatio[0] ?? "") : typeof rawRatio === "string" ? rawRatio : "";
    const body: Json = {
        model: request.providerModelId,
        content,
        duration,
        // Media input makes the provider derive the ratio; asking for a fixed ratio would fight it.
        ratio: references.length || frames.length ? "adaptive" : requested || "16:9",
        generate_audio: fields.generate_audio === undefined ? true : fields.generate_audio === true,
    };
    if (request.params.resolution) body.resolution = String(request.params.resolution).toUpperCase();
    return { body };
}

export class MinimaxProvider implements GenerationProvider {
    readonly id: ProviderId = "minimax";
    constructor(private readonly options: Partial<Options> = {}) {}

    private config(override?: string): string {
        const key = override ?? this.options.apiKey ?? process.env.MINIMAX_API_KEY;
        if (!key?.trim()) return fail("NOT_CONFIGURED");
        return key;
    }

    private async call(url: string, phase: "submit" | "poll", signal: AbortSignal | undefined, secret: string | undefined, body?: Json): Promise<Json> {
        const key = this.config(secret);
        const transport = createProviderTransport("MINIMAX", phase, signal, this.options.fetcher);
        transport.assertActive();
        try {
            const response = await transport.fetch(url, {
                method: body ? "POST" : "GET",
                cache: "no-store",
                headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
                ...(body ? { body: JSON.stringify(body) } : {}),
            });
            if (!response.ok) {
                await response.body?.cancel();
                throw providerHttpError("MINIMAX", phase, response.status, response.headers.get("retry-after"));
            }
            let result: unknown;
            try { result = await response.json(); } catch { throw invalidProviderResponse("MINIMAX", phase); }
            return providerObject(result, "MINIMAX", phase);
        } catch (error) { throw transport.classify(error); }
    }

    async submit(request: ProviderGenerationRequest): Promise<ProviderSubmission> {
        if (request.signal?.aborted) fail("ABORTED");
        if (request.mediaType === "image") return this.submitImage(request);
        return this.submitVideo(request);
    }

    private async submitImage(request: ProviderGenerationRequest): Promise<ProviderSubmission> {
        const { path, body } = buildMinimaxImageRequest(request);
        const response = await this.call(`${MINIMAX_API_ORIGIN}${path}`, "submit", request.signal, request.connection?.secret, body);
        if (!Array.isArray(response.data) || !response.data.length) throw invalidProviderResponse("MINIMAX", "submit");
        const items = response.data as Json[];
        // One blocked picture in a batch must not be reported as a finished generation.
        if (items.some(item => item && typeof item === "object" && item.error)) fail("PARTIAL_RESULT");
        const assets = items
            .map(item => (item && typeof item === "object" ? item.url : undefined))
            .filter((url): url is string => typeof url === "string" && url.startsWith("https://"))
            .map(url => ({ url, mimeType: "image/jpeg" }));
        if (assets.length !== items.length) throw invalidProviderResponse("MINIMAX", "submit");
        return { status: "COMPLETED", assets };
    }

    private async submitVideo(request: ProviderGenerationRequest): Promise<ProviderSubmission> {
        if (!isMinimaxVideoModel(request.providerModelId)) fail("UNSUPPORTED_MODEL");
        const { body } = buildMinimaxVideoRequest(request);
        const response = await this.call(`${MINIMAX_VIDEO_ORIGIN}${MINIMAX_VIDEO_CREATE}`, "submit", request.signal, request.connection?.secret, body);
        if (typeof response.task_id !== "string" || !TASK_ID.test(response.task_id)) throw invalidProviderResponse("MINIMAX", "submit");
        return { status: "CREATED", operation: { version: 1, taskId: response.task_id }, providerTaskId: response.task_id };
    }

    async poll(request: ProviderPollRequest): Promise<ProviderPollResult> {
        const operation = providerObject(request.operation, "MINIMAX", "poll") as { version?: unknown; taskId?: unknown };
        if (operation.version !== 1 || typeof operation.taskId !== "string" || !TASK_ID.test(operation.taskId)) fail("OPERATION");
        const taskId = String(operation.taskId);
        const result = await this.call(`${MINIMAX_VIDEO_ORIGIN}${MINIMAX_VIDEO_QUERY}/${encodeURIComponent(taskId)}`, "poll", request.signal, request.connection?.secret);
        const task = providerObject(result.task, "MINIMAX", "poll");
        const status = String(task.status);
        if (status === "failed") {
            const error = task.error as { code?: unknown } | undefined;
            return { status: "FAILED", error: typeof error?.code === "string" ? error.code : "ERR_MINIMAX_TASK_FAILED", operation };
        }
        if (status === "queued" || status === "running") return { status: "IN_PROGRESS", operation };
        if (status !== "succeeded") fail("STATUS");
        const content = providerObject(task.content, "MINIMAX", "poll");
        if (typeof content.url !== "string") throw invalidProviderResponse("MINIMAX", "poll");
        const key = this.config(request.connection?.secret);
        return { status: "COMPLETED", operation, assets: [await this.download(content.url, key, request.signal)] };
    }

    private async download(url: string, key: string, signal?: AbortSignal): Promise<{ data: Uint8Array; mimeType: string }> {
        const transport = createProviderTransport("MINIMAX", "poll", signal, this.options.fetcher);
        try {
            const response = await transport.fetch(url, { cache: "no-store", headers: { Authorization: `Bearer ${key}`, Accept: "video/*" } });
            if (!response.ok) { await response.body?.cancel(); throw providerHttpError("MINIMAX", "poll", response.status, response.headers.get("retry-after")); }
            const declared = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
            if (declared && !declared.startsWith("video/")) { await response.body?.cancel(); throw invalidProviderResponse("MINIMAX", "poll"); }
            const data = new Uint8Array(await response.arrayBuffer());
            if (!data.byteLength || data.byteLength > 200 * 1024 * 1024) throw invalidProviderResponse("MINIMAX", "poll");
            return { data, mimeType: declared || "video/mp4" };
        } catch (error) { throw transport.classify(error); }
    }
}