import "server-only";

/**
 * Fenrir video contracts, reviewed against the live `https://oni.lio.id/v1/videos`
 * API on 2026-11-28. Only fields the endpoint validates are exposed; unknown
 * parameters are ignored upstream, so the catalog stays deliberately small.
 */
import type { ModelCapabilities } from "@/models/capabilities/types";

const ENDPOINT = "https://oni.lio.id/v1/videos";

/** `GET /v1/videos` is a free, non-billable list the connection check can read. */
export const FENRIR_VIDEO_ORIGIN = "https://oni.lio.id";
export const FENRIR_VIDEO_ENDPOINT = ENDPOINT;

export const FENRIR_VIDEO_MODELS = ["minimax/minimax-h3", "minimax/minimax-h3-turbo"] as const;
export type FenrirVideoModel = (typeof FENRIR_VIDEO_MODELS)[number];
export const isFenrirVideoModel = (id: string): id is FenrirVideoModel => (FENRIR_VIDEO_MODELS as readonly string[]).includes(id);

/** Accepted by the endpoint but undocumented; confirm before exposing. */
export const FENRIR_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
export const FENRIR_RESOLUTIONS = ["768p", "2k"] as const;
export const FENRIR_DURATIONS = Array.from({ length: 12 }, (_, index) => index + 4);
export const FENRIR_FPS = 24;
export const FENRIR_MAX_PROMPT = 2000;

export const FENRIR_VIDEO_CAPABILITIES: Record<FenrirVideoModel, ModelCapabilities> = {
    "minimax/minimax-h3": capability("minimax/minimax-h3", "MiniMax H3"),
    "minimax/minimax-h3-turbo": capability("minimax/minimax-h3-turbo", "MiniMax H3 Turbo"),
};

function capability(id: FenrirVideoModel, label: string): ModelCapabilities {
    return {
        id,
        label: `${label} - Fenrir`,
        family: "MiniMax",
        variant: "BYOK",
        group: "Fenrir",
        category: "Generate",
        provider: "fenrir",
        provider_model_id: id,
        provider_mode: "video",
        prompt_required: true,
        prompt_supported: true,
        prompt_max: FENRIR_MAX_PROMPT,
        duration: { options: FENRIR_DURATIONS.map(String), default: "4" },
        aspect_ratio: { options: FENRIR_RATIOS.map((ratio): [string, string] => [ratio, ratio]), default: ["16:9", "16:9"] },
        size: false,
        resolution_variant: { options: [...FENRIR_RESOLUTIONS], default: "768p" },
        negative_prompt: false,
        cfg_scale: false,
        style: false,
        shot_type: false,
        prompt_expansion: false,
        elements: false,
        seed: false,
        media_slots: [
            // The endpoint accepts one `input_reference` file (multipart), so only a first frame is exposed there.
            { id: "first_frame", label: "First frame", kind: "image", max_count: 1, min_count: 0, multiple: false, required: false },
            // Reference images use the documented ref2va mode: up to nine image parts. Turbo rejects ref2va,
            // so offering the slot there would only produce a 400 after the user attached files.
            ...(id === "minimax/minimax-h3"
                ? [{ id: "reference_images", label: "Reference images", kind: "image", max_count: 9, min_count: 0, multiple: true, required: false } as const]
                : []),
        ],
        custom_fields: [],
        sort_key: -100,
    };
}