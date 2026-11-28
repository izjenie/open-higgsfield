import assert from "node:assert/strict";
import test from "node:test";
import { createModuleLoader } from "./test-module-loader.mjs";

const loader = createModuleLoader({ mocks: { "server-only": {} } });
const fenrir = loader.load("src/server/providers/fenrir.ts");
const catalog = loader.load("src/server/catalog/fenrir.ts");
const video = loader.load("src/server/catalog/video.ts");

const plain = value => JSON.parse(JSON.stringify(value));
const capabilities = video.VIDEO_CAPABILITIES["minimax/minimax-h3-turbo"];
assert.ok(capabilities, "Fenrir models are part of the video catalog");

function request(overrides = {}) {
    const modelId = overrides.providerModelId ?? "minimax/minimax-h3-turbo";
    return {
        mediaType: "video",
        modelId,
        providerModelId: modelId,
        providerMode: "video",
        capabilities: video.VIDEO_CAPABILITIES[overrides.catalogId ?? modelId],
        params: { model_id: modelId, prompt: "a slow tracking shot of a lantern in the rain", duration: "4", aspect_ratio: "16:9", resolution: "768p", ...overrides.params },
        media: { slots: {}, images: {} },
        ...overrides,
    };
}

test("Fenrir capability contract exposes only the controls the endpoint validates", () => {
    for (const id of catalog.FENRIR_VIDEO_MODELS) {
        const cap = video.VIDEO_CAPABILITIES[id];
        assert.equal(cap.provider, "fenrir");
        assert.equal(cap.group, "Fenrir");
        assert.equal(cap.provider_model_id, id);
        assert.equal(cap.prompt_required, true);
        assert.deepEqual(plain(cap.media_slots), []);
        assert.deepEqual(plain(cap.custom_fields), []);
        assert.equal(cap.seed, false);
        assert.ok(cap.duration && cap.duration.options.includes("4") && cap.duration.options.includes("15"));
        assert.ok(video.VIDEO_CAPABILITY_GROUPS.includes("Fenrir"));
    }
});

test("Fenrir request bodies map canonical controls onto the /v1/videos contract", () => {
    const { body, model } = fenrir.buildFenrirRequest(request());
    assert.equal(model, "minimax/minimax-h3-turbo");
    assert.deepEqual(plain(body), { model, prompt: "a slow tracking shot of a lantern in the rain", seconds: 4, aspect_ratio: "16:9", resolution: "768p", fps: 24 });

    const defaults = fenrir.buildFenrirRequest(request({ params: { model_id: "x", prompt: "x" } })).body;
    assert.equal(defaults.seconds, 4);
    assert.equal(defaults.aspect_ratio, undefined);
    assert.equal(defaults.resolution, undefined);
});

test("Fenrir rejects unsupported input before a billable submission", () => {
    const rejects = [
        request({ params: { model_id: "x", prompt: "" } }),
        request({ params: { model_id: "x", prompt: "   " } }),
        request({ params: { model_id: "x", prompt: "a".repeat(catalog.FENRIR_MAX_PROMPT + 1) } }),
        request({ params: { model_id: "x", prompt: "x", duration: "3" } }),
        request({ params: { model_id: "x", prompt: "x", duration: "16" } }),
        request({ params: { model_id: "x", prompt: "x", aspect_ratio: "2:1" } }),
        request({ params: { model_id: "x", prompt: "x", resolution: "1080p" } }),
        request({ params: { model_id: "x", prompt: "x", seed: 7 } }),
        request({ params: { model_id: "x", prompt: "x", negative_prompt: "blur" } }),
        request({ media: { slots: { reference_images: ["https://example.com/a.png"] } } }),
        request({ providerModelId: "minimax/minimax-h3-max", catalogId: "minimax/minimax-h3-turbo" }),
        request({ catalogId: "minimax/minimax-h3-turbo", mediaType: "image" }),
    ];
    for (const input of rejects) assert.throws(() => fenrir.buildFenrirRequest(input), /ERR_FENRIR_/);
});

test("Fenrir submission and polling normalize the OpenAI-style video object", async () => {
    const calls = [];
    const fetcher = async (url, init) => {
        calls.push({ url, method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) });
        if (init.method === "POST") return Response.json({ id: "video_gen_abc123", object: "video", model: "minimax/minimax-h3-turbo", status: "queued", seconds: 4 });
        if (url.endsWith("/content")) return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { headers: { "content-type": "video/mp4" } });
        return Response.json({ id: "video_gen_abc123", object: "video", model: "minimax/minimax-h3-turbo", status: "completed", seconds: 4 });
    };
    const provider = new fenrir.FenrirProvider({ apiKey: "synthetic-key", fetcher });
    const connection = { id: "conn_fenrir", providerId: "fenrir", secret: "synthetic-key", metadata: {} };
    const submission = await provider.submit(request({ connection }));
    assert.equal(submission.status, "CREATED");
    assert.equal(submission.providerTaskId, "video_gen_abc123");
    assert.equal(calls[0].url, "https://oni.lio.id/v1/videos");
    assert.equal(calls[0].headers.Authorization, "Bearer synthetic-key");
    assert.deepEqual(plain(calls[0].body), { model: "minimax/minimax-h3-turbo", prompt: "a slow tracking shot of a lantern in the rain", seconds: 4, aspect_ratio: "16:9", resolution: "768p", fps: 24 });

    const polled = await provider.poll({ mediaType: "video", providerModelId: "minimax/minimax-h3-turbo", operation: submission.operation, connection });
    assert.equal(polled.status, "COMPLETED");
    assert.equal(calls[1].url, "https://oni.lio.id/v1/videos/video_gen_abc123");
    // The content route authenticates, so the bytes are fetched here rather than exposed as a URL.
    assert.equal(calls[2].url, "https://oni.lio.id/v1/videos/video_gen_abc123/content");
    assert.equal(calls[2].headers.Authorization, "Bearer synthetic-key");
    assert.equal(polled.assets[0].url, undefined);
    assert.equal(polled.assets[0].mimeType, "video/mp4");
    assert.equal(polled.assets[0].data.byteLength, 8);
});

test("Fenrir polling maps upstream failure and rejects a mismatched operation", async () => {
    const failed = new fenrir.FenrirProvider({ apiKey: "k", fetcher: async () => Response.json({ id: "video_gen_abc123", object: "video", model: "minimax/minimax-h3", status: "failed" }) });
    const result = await failed.poll({ mediaType: "video", providerModelId: "minimax/minimax-h3", operation: { version: 1, taskId: "video_gen_abc123", model: "minimax/minimax-h3" } });
    assert.equal(result.status, "FAILED");
    assert.equal(result.error, "ERR_FENRIR_TASK_FAILED");

    let fetched = 0;
    const mismatch = new fenrir.FenrirProvider({ apiKey: "k", fetcher: async () => { fetched++; return Response.json({}); } });
    await assert.rejects(mismatch.poll({ mediaType: "video", providerModelId: "minimax/minimax-h3", operation: { version: 1, taskId: "video_gen_abc123", model: "minimax/minimax-h3-turbo" } }), /ERR_FENRIR_OPERATION/);
    await assert.rejects(mismatch.poll({ mediaType: "video", providerModelId: "minimax/minimax-h3", operation: { pollUrl: "https://example.com" } }), /ERR_FENRIR_OPERATION/);
    assert.equal(fetched, 0);

    await assert.rejects(new fenrir.FenrirProvider({ apiKey: "   " }).submit(request()), /ERR_FENRIR_NOT_CONFIGURED/);
});

test("Fenrir submission never labels a lost response as a definitive rejection after dispatch", async () => {
    const provider = new fenrir.FenrirProvider({ apiKey: "k", fetcher: async () => { throw new TypeError("socket hang up"); } });
    await assert.rejects(provider.submit(request()), (error) => error.code === "ERR_FENRIR_REQUEST_FAILED" && error.submissionUncertain === true);
});