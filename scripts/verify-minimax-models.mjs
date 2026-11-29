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
const minimax = loader.load("src/server/providers/minimax.ts");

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
test("MiniMax builds a text-to-image body without reference fields", () => {
    const { path, body } = minimax.buildMinimaxImageRequest({ mediaType: "image", providerModelId: "MiniMax-H3-Image", params: { prompt: "a cat", size: "1024x1024" }, media: { slots: {} } });
    assert.equal(path, "/v1/images/generations");
    assert.deepEqual(plain(body), { model: "MiniMax-H3-Image", prompt: "a cat", size: "1024x1024", n: 1, response_format: "url", output_format: "jpeg" });
});

test("MiniMax builds an edit body with one reference per image and keeps the order", () => {
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/a.jpg";
    const { path, body } = minimax.buildMinimaxImageRequest({ mediaType: "image", providerModelId: "MiniMax-H3-Image", params: { prompt: "replace cat with dog", aspect_ratio: "16:9", field_values: { area: "1K" } }, media: { slots: { reference_images: [url, url] } } });
    assert.equal(path, "/v1/images/edits");
    assert.deepEqual(plain(body.images), [{ image_url: url }, { image_url: url }]);
    assert.equal(body.aspect_ratio, "16:9");
    assert.equal(body.area, "1K");
    assert.equal(body.size, undefined);
});

test("MiniMax rejects size combined with aspect_ratio or area, and more than sixteen references", () => {
    assert.throws(() => minimax.buildMinimaxImageRequest({ mediaType: "image", providerModelId: "MiniMax-H3-Image", params: { prompt: "x", size: "1024x1024", aspect_ratio: "16:9" }, media: { slots: {} } }), /ERR_MINIMAX_SIZE_CONFLICT/);
    assert.throws(() => minimax.buildMinimaxImageRequest({ mediaType: "image", providerModelId: "MiniMax-H3-Image", params: { prompt: "x", size: "auto", field_values: { area: "2K" } }, media: { slots: {} } }), /ERR_MINIMAX_SIZE_CONFLICT/);
    assert.throws(() => minimax.buildMinimaxImageRequest({ mediaType: "image", providerModelId: "MiniMax-H3-Image", params: { prompt: "x" }, media: { slots: { reference_images: Array.from({ length: 17 }, () => "https://e.com/a.jpg") } } }), /ERR_MINIMAX_REFERENCE_COUNT/);
});

test("MiniMax reports a partial image batch as a failure instead of a success", async () => {
    const fetcher = async () => Response.json({ created: 1, data: [{ url: "https://e.com/ok.jpg" }, { error: { message: "blocked" } }] });
    const provider = new minimax.MinimaxProvider({ apiKey: "k", fetcher });
    await assert.rejects(provider.submit({ mediaType: "image", providerModelId: "MiniMax-H3-Image", params: { prompt: "x" }, media: { slots: {} }, connection: { id: "c", providerId: "minimax", secret: "k", metadata: {} } }), /ERR_MINIMAX_PARTIAL_RESULT/);
});
