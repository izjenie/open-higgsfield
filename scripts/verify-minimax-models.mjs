import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { createModuleLoader } from "./test-module-loader.mjs";

/** The loader runs backend code outside Next, where the native sharp binding rejects buffers from its context. */
const runtimeMock = {
    taskWorkerMode: () => "local", localWorkerEnabled: () => false,
    boundedSignal: (ms, parent) => parent ? AbortSignal.any([AbortSignal.timeout(ms ?? 60_000), parent]) : AbortSignal.timeout(ms ?? 60_000),
    observationDeadline: (now) => new Date(now + 86_400_000).toISOString(), SUBMISSION_LEASE_MS: 30_000,
    safeErrorCode: (error, fallback = "ERR_GENERATION_FAILED") => {
        for (const value of [error?.code, error?.message]) if (typeof value === "string" && /^ERR_[A-Z0-9_]{1,100}$/.test(value)) return value;
        return fallback;
    },
    queryRetry: (error, failures) => ({ retryable: error?.retryable !== false, delayMs: 10_000 * 2 ** Math.min(8, failures), code: error?.code ?? "ERR_PROVIDER_QUERY_RETRY" }),
};

const loader = createModuleLoader({ mocks: { "server-only": {}, sharp, "@/server/tasks/runtime": runtimeMock } });
const imageCatalog = loader.load("src/server/catalog/image.ts");
const videoCatalog = loader.load("src/server/catalog/video.ts");

const plain = value => JSON.parse(JSON.stringify(value));

test("MiniMax exposes one image model and one video model with the documented limits", () => {
    const image = imageCatalog.IMAGE_CAPABILITIES["MiniMax-H3-Image"];
    assert.equal(image.provider, "minimax");
    assert.deepEqual(plain(image.media_slots).map(slot => [slot.id, slot.max_count]), [["reference_images", 16]]);

    const video = videoCatalog.VIDEO_CAPABILITIES["MiniMax-H3"];
    assert.equal(video.provider, "minimax");
    assert.deepEqual(plain(video.media_slots).map(slot => [slot.id, slot.max_count]), [
        ["first_frame", 1], ["last_frame", 1], ["reference_images", 9], ["reference_videos", 3], ["reference_audios", 3],
    ]);
    assert.ok(video.duration.options.every(value => Number(value) >= 4 && Number(value) <= 15));
    assert.equal(plain(video.aspect_ratio.options).map(option => option[0]).includes("adaptive"), true);
});

test("MiniMax images default to the cheapest area level", () => {
    const area = imageCatalog.IMAGE_CAPABILITIES["MiniMax-H3-Image"].custom_fields.find(field => field.id === "area");
    assert.equal(area.default, "1K");
    assert.deepEqual(plain(area.options), ["1K", "2K", "4K"]);
});