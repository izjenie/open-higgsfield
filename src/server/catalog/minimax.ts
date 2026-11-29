import "server-only";

/**
 * MiniMax direct API contracts, reviewed against `https://api.minimax.io` on 2026-11-29.
 * Images are synchronous (`/v1/images/*`); video is a task (`/v2/video_generation` + query).
 */
import type { ImageModelCapability, ModelCapabilities } from "@/models/capabilities/types";

export const MINIMAX_IMAGE_MODEL = "MiniMax-H3-Image";
export const MINIMAX_VIDEO_MODEL = "MiniMax-H3";
export const MINIMAX_API_ORIGIN = "https://api.minimax.io";
export const MINIMAX_VIDEO_ORIGIN = MINIMAX_API_ORIGIN;
export const MINIMAX_VIDEO_CREATE = "/v2/video_generation";
export const MINIMAX_VIDEO_QUERY = "/v2/query/video_generation";
export const MINIMAX_MAX_PROMPT = 7000;
export const MINIMAX_MAX_IMAGE_REFS = 16;
export const MINIMAX_MAX_VIDEO_IMAGES = 9;
export const MINIMAX_MAX_REFERENCE_VIDEOS = 3;
export const MINIMAX_MAX_REFERENCE_AUDIOS = 3;
export const MINIMAX_MAX_MIXED_FILES = 12;
/** `area` is explicit because the server default is 4K, which is the most expensive option. */
export const MINIMAX_AREA_LEVELS = ["1K", "2K", "4K"] as const;
export const MINIMAX_IMAGE_OUTPUT_FORMATS = ["jpeg", "png", "webp"] as const;
export const MINIMAX_VIDEO_RESOLUTIONS = ["768P", "2K"] as const;
export const MINIMAX_VIDEO_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16", "adaptive"] as const;
export const MINIMAX_VIDEO_DURATIONS = Array.from({ length: 12 }, (_, index) => index + 4);

export const isMinimaxVideoModel = (id: string): boolean => id === MINIMAX_VIDEO_MODEL;

export const MINIMAX_IMAGE_CAPABILITIES: Record<string, ImageModelCapability> = {
    [MINIMAX_IMAGE_MODEL]: {
        id: MINIMAX_IMAGE_MODEL,
        label: "MiniMax H3 Image - MiniMax",
        family: "MiniMax",
        variant: "BYOK",
        group: "MiniMax",
        category: "Generate",
        provider: "minimax",
        provider_model_id: MINIMAX_IMAGE_MODEL,
        provider_mode: "native-image",
        prompt_required: true,
        prompt_supported: true,
        prompt_max: MINIMAX_MAX_PROMPT,
        duration: false,
        aspect_ratio: { options: [["1:1", "1:1"], ["16:9", "16:9"], ["9:16", "9:16"], ["4:3", "4:3"], ["3:4", "3:4"]], default: ["1:1", "1:1"] },
        size: false,
        resolution_variant: false,
        negative_prompt: false,
        cfg_scale: false,
        style: false,
        shot_type: false,
        prompt_expansion: false,
        elements: false,
        seed: false,
        media_slots: [
            // With no reference the request is text-to-image; with one or more it is an edit of those pictures.
            { id: "reference_images", label: "Reference images", kind: "image", max_count: MINIMAX_MAX_IMAGE_REFS, min_count: 0, multiple: true, required: false },
        ],
        custom_fields: [
            // Explicit, because omitting it lets the server choose 4K, the most expensive area.
            { id: "area", label: "Area", type: "select", options: [...MINIMAX_AREA_LEVELS], default: "1K" },
            { id: "output_format", label: "Format", type: "select", options: [...MINIMAX_IMAGE_OUTPUT_FORMATS], default: "jpeg" },
            { id: "count", label: "Images", type: "number", minimum: 1, default: 1 },
        ],
        has_edit_variant: false,
        sort_key: -110,
    },
};

export const MINIMAX_VIDEO_CAPABILITIES: Record<string, ModelCapabilities> = {
    [MINIMAX_VIDEO_MODEL]: {
        id: MINIMAX_VIDEO_MODEL,
        label: "MiniMax H3 - MiniMax",
        family: "MiniMax",
        variant: "BYOK",
        group: "MiniMax",
        category: "Generate",
        provider: "minimax",
        provider_model_id: MINIMAX_VIDEO_MODEL,
        provider_mode: "video",
        prompt_required: true,
        prompt_supported: true,
        prompt_max: MINIMAX_MAX_PROMPT,
        duration: { options: MINIMAX_VIDEO_DURATIONS.map(String), default: "4" },
        aspect_ratio: { options: MINIMAX_VIDEO_RATIOS.map((ratio): [string, string] => [ratio, ratio]), default: ["16:9", "16:9"] },
        size: false,
        resolution_variant: { options: [...MINIMAX_VIDEO_RESOLUTIONS], default: "768P" },
        negative_prompt: false,
        cfg_scale: false,
        style: false,
        shot_type: false,
        prompt_expansion: false,
        elements: false,
        seed: false,
        media_slots: [
            // Frame roles and reference roles are different modes upstream and cannot be mixed.
            { id: "first_frame", label: "First frame", kind: "image", max_count: 1, min_count: 0, multiple: false, required: false },
            { id: "last_frame", label: "Last frame", kind: "image", max_count: 1, min_count: 0, multiple: false, required: false },
            { id: "reference_images", label: "Reference images", kind: "image", max_count: MINIMAX_MAX_VIDEO_IMAGES, min_count: 0, multiple: true, required: false },
            { id: "reference_videos", label: "Reference videos", kind: "video", max_count: MINIMAX_MAX_REFERENCE_VIDEOS, min_count: 0, multiple: true, required: false },
            { id: "reference_audios", label: "Reference audio", kind: "audio", max_count: MINIMAX_MAX_REFERENCE_AUDIOS, min_count: 0, multiple: true, required: false },
        ],
        custom_fields: [
            { id: "generate_audio", label: "Generate audio", type: "checkbox", default: true },
        ],
        sort_key: -110,
    },
};