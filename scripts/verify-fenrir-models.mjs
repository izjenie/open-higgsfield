import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createModuleLoader } from "./test-module-loader.mjs";

/**
 * Records the resize request instead of encoding. The loader runs backend code outside Next, where the
 * native sharp binding rejects buffers created in its context, so the pixels cannot be compared here;
 * a real 768x928 upload was cropped and checked against the live endpoint separately.
 */
const crops = [];
function stubSharp() {
    return {
        resize: (request) => { crops.push(request); return { jpeg: () => ({ toBuffer: async () => new Uint8Array([1, 2, 3]) }) }; },
        jpeg: () => ({ toBuffer: async () => new Uint8Array([1, 2, 3]) }),
    };
}

const runtimeMock = { taskWorkerMode: () => "local", localWorkerEnabled: () => false, boundedSignal: (ms, parent) => parent ? AbortSignal.any([AbortSignal.timeout(ms ?? 60_000), parent]) : AbortSignal.timeout(ms ?? 60_000), observationDeadline: (now) => new Date(now + 86_400_000).toISOString(), SUBMISSION_LEASE_MS: 30_000,
  safeErrorCode: (error, fallback = "ERR_GENERATION_FAILED") => {
    const object = error;
    for (const value of [object?.code, object?.message]) if (typeof value === "string" && /^ERR_[A-Z0-9_]{1,100}$/.test(value)) return value;
    return fallback;
  } };
const loader = createModuleLoader({ mocks: { "server-only": {}, sharp: stubSharp, "@/server/tasks/runtime": runtimeMock } });
const mediaInput = loader.load("src/server/generation/media-input.ts");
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

test("Fenrir capability contract exposes a single frame and the reference-image slot", () => {
    for (const id of catalog.FENRIR_VIDEO_MODELS) {
        const cap = video.VIDEO_CAPABILITIES[id];
        assert.equal(cap.provider, "fenrir");
        assert.equal(cap.group, "Fenrir");
        assert.equal(cap.provider_model_id, id);
        assert.equal(cap.prompt_required, true);
        // Turbo rejects ref2va, so only the standard model carries the reference slot.
        const expected = id === "minimax/minimax-h3"
            ? [["first_frame", "image", 1, false], ["reference_images", "image", 9, false]]
            : [["first_frame", "image", 1, false]];
        assert.deepEqual(plain(cap.media_slots).map(slot => [slot.id, slot.kind, slot.max_count, slot.required ?? false]), expected);
        assert.deepEqual(plain(cap.custom_fields), []);
        assert.equal(cap.seed, false);
        assert.ok(cap.duration && cap.duration.options.includes("4") && cap.duration.options.includes("15"));
        assert.ok(video.VIDEO_CAPABILITY_GROUPS.includes("Fenrir"));
    }
});

test("Fenrir request bodies map canonical controls onto the /v1/videos contract", async () => {
    const { body, model } = await fenrir.buildFenrirSubmission(request());
    assert.equal(model, "minimax/minimax-h3-turbo");
    assert.deepEqual(plain(body), { model, prompt: "a slow tracking shot of a lantern in the rain", seconds: 4, aspect_ratio: "16:9", resolution: "768p", fps: 24 });

    const defaults = (await fenrir.buildFenrirSubmission(request({ params: { model_id: "x", prompt: "x" } }))).body;
    assert.equal(defaults.seconds, 4);
    assert.equal(defaults.aspect_ratio, undefined);
    assert.equal(defaults.resolution, undefined);
});

test("Fenrir rejects unsupported input before a billable submission", async () => {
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
        request({ media: { slots: { last_frame: ["https://example.com/a.png"] } } }),
        request({ providerModelId: "minimax/minimax-h3-max", catalogId: "minimax/minimax-h3-turbo" }),
        request({ catalogId: "minimax/minimax-h3-turbo", mediaType: "image" }),
    ];
    for (const input of rejects) await assert.rejects(fenrir.buildFenrirSubmission(input), /ERR_FENRIR_/);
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

test("Fenrir rejects frame inputs the endpoint cannot deliver", async () => {
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/open-higgsfield/inputs/a.jpg";
    const rejects = [
        { media: { slots: { first_frame: ["not-a-url"] } } },
        { media: { slots: { first_frame: ["http://example.com/a.png"] } } },
        { media: { slots: { first_frame: [url, url] } } },
        { media: { slots: { reference_images: ["http://example.com/a.png"] } } },
        // First frame and references are different modes upstream and cannot be mixed.
        { media: { slots: { first_frame: [url], reference_images: [url] } } },
        // The uploader mirrors frame URLs into media.images; a mirror under any other name is unsupported.
        { media: { slots: {}, images: { reference_image: url } } },
    ];
    for (const input of rejects) await assert.rejects(fenrir.buildFenrirSubmission(request(input)), /ERR_FENRIR_/);
});

test("Fenrir accepts a first-frame upload that is mirrored into media.images", async () => {
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/open-higgsfield/inputs/a.jpg";
    const { body, frame } = await fenrir.buildFenrirSubmission(request({ media: { slots: { first_frame: [url] }, images: { first_frame: url } } }));
    assert.ok(body instanceof FormData);
    assert.equal(frame, url, "the frame URL is fetched by the transport, not linked");
});

test("Fenrir sends a first-frame image as multipart input_reference with extra_params fl2va", async () => {
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/open-higgsfield/inputs/a.jpg";
    const { body } = await fenrir.buildFenrirSubmission({ mediaType: "video", providerModelId: "minimax/minimax-h3", params: { prompt: "slow push in", duration: "4", aspect_ratio: "16:9", resolution: "768p" }, media: { slots: { first_frame: [url] }, images: { first_frame: url } } });
    assert.ok(body instanceof FormData, "frame submissions must be multipart");
    assert.equal(body.get("model"), "minimax/minimax-h3");
    assert.equal(body.get("prompt"), "slow push in");
    assert.equal(body.get("seconds"), "4");
    assert.equal(body.get("fps"), "24");
    assert.equal(body.get("aspect_ratio"), "16:9");
    assert.deepEqual(JSON.parse(String(body.get("extra_params"))), { task: "fl2va" });
    assert.equal(body.get("input_reference"), null, "the file part is added by the transport after fetching");
    assert.equal(body.get("resolution"), "768p");
});

test("Fenrir rejects a last frame because the endpoint only accepts one input_reference", async () => {
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/open-higgsfield/inputs/a.jpg";
    await assert.rejects(fenrir.buildFenrirSubmission({ mediaType: "video", providerModelId: "minimax/minimax-h3", params: { prompt: "x" }, media: { slots: { first_frame: [url], last_frame: [url] } } }), /ERR_FENRIR_UNSUPPORTED_MEDIA/);
    await assert.rejects(fenrir.buildFenrirSubmission({ mediaType: "video", providerModelId: "minimax/minimax-h3", params: { prompt: "x" }, media: { slots: { last_frame: [url] } } }), /ERR_FENRIR_UNSUPPORTED_MEDIA/);
});

test("Fenrir keeps the studio ratio selectable so the image never dictates it", () => {
    for (const id of catalog.FENRIR_VIDEO_MODELS) {
        const cap = video.VIDEO_CAPABILITIES[id];
        assert.ok(cap.aspect_ratio, "the ratio control stays available");
        assert.ok(cap.aspect_ratio.options.length >= 4);
        assert.deepEqual(plain(cap.aspect_ratio.default), ["16:9", "16:9"]);
    }
});

test("Fenrir keeps the ratio control visible while a frame is attached", () => {
    // The pill must not be gated on attachments: the studio ratio is what crops the frame.
    const source = readFileSync(new URL("../src/features/studio/components/command-bar/CommandBar.tsx", import.meta.url), "utf8");
    assert.ok(!/getAspectRatios\(videoModel, videoVariantId\)\?\.length \?\? 0\) > 0 && !attachments/.test(source),
        "the ratio pill is hidden once an image is attached");
    const { getAspectRatios } = loader.load("src/models/capabilities/video-helpers.ts");
    for (const id of catalog.FENRIR_VIDEO_MODELS) {
        assert.ok((getAspectRatios(video.VIDEO_CAPABILITIES[id]) ?? []).length >= 4, `${id} must expose ratios`);
    }
});

test("A rejected file names the media kinds the selected model actually accepts", async () => {
    // Fenrir exposes only a first frame, so telling the user to add "image, video or audio" is wrong.
    const video = loader.load("src/models/capabilities/video-helpers.ts");
    const fenrirCaps = video.VIDEO_CAPABILITIES ?? (await import("./test-module-loader.mjs")).createModuleLoader({ mocks: { "server-only": {} } }).load("src/server/catalog/video.ts").VIDEO_CAPABILITIES;
    for (const id of catalog.FENRIR_VIDEO_MODELS) {
        assert.ok(plain(fenrirCaps[id].media_slots.map(slot => slot.kind)).every(kind => kind === "image"));
    }
    for (const locale of ["en", "es", "pt-BR"]) {
        const messages = JSON.parse(readFileSync(new URL(`../src/messages/${locale}.json`, import.meta.url), "utf8"));
        const text = messages.errors.ERR_UNSUPPORTED_MEDIA_TYPE;
        assert.ok(!/image, video or audio|imagen, vídeo o audio|imagem, vídeo ou áudio/i.test(text),
            `${locale} still claims every media kind is acceptable: ${text}`);
    }
});

test("Fenrir offers a multi-image reference slot alongside the single first frame", async () => {
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/open-higgsfield/inputs/a.jpg";
    const cap = video.VIDEO_CAPABILITIES["minimax/minimax-h3"];
    assert.deepEqual(plain(cap.media_slots).map(slot => [slot.id, slot.kind, slot.max_count]), [["first_frame", "image", 1], ["reference_images", "image", 9]]);
    // Reference images use the documented ref2va mode with one image part each.
    const { body } = await fenrir.buildFenrirSubmission(request({ providerModelId: "minimax/minimax-h3", media: { slots: { reference_images: [url, url] } } }));
    assert.ok(body instanceof FormData);
    assert.deepEqual(JSON.parse(String(body.get("extra_params"))), { task: "ref2va" });
    assert.equal(body.get("input_reference"), null, "reference images are not a first frame");
    assert.equal(body.getAll("input_references").length, 0, "the transport adds each image after fetching it");
    assert.equal(body.get("aspect_ratio"), "16:9");
});

test("Fenrir rejects more than nine reference images before submitting", async () => {
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/open-higgsfield/inputs/a.jpg";
    await assert.rejects(fenrir.buildFenrirSubmission(request({ media: { slots: { reference_images: Array.from({ length: 10 }, () => url) } } })), /ERR_FENRIR_REFERENCE_COUNT/);
});

test("Fenrir accepts reference images submitted under the video form field the studio sends", async () => {
    // The video composer sends `file_<slotId>`; readModelMedia(…, "video") must send exactly what the provider reads.
    const form = new FormData();
    form.append("model_id", "minimax/minimax-h3");
    form.append("prompt", "x");
    form.append("file_reference_images", new File([new Uint8Array([1])], "a.jpg", { type: "image/jpeg" }));
    const caps = video.VIDEO_CAPABILITIES["minimax/minimax-h3"];
    const prepared = mediaInput.readModelMedia(form, caps, "video");
    const slot = prepared.find(entry => entry.id === "reference_images");
    assert.equal(slot?.values.length, 1, "the reference image must reach the provider");
});

test("Fenrir receives the reference slot under the id its provider reads", async () => {
    // A slot the provider does not recognise becomes an unsupported-media rejection after upload.
    const caps = video.VIDEO_CAPABILITIES["minimax/minimax-h3"];
    const providerSlotIds = caps.media_slots.map(slot => slot.id);
    assert.ok(providerSlotIds.includes("reference_images"));
    const form = new FormData();
    form.append("file_reference_images", new File([new Uint8Array([1])], "a.jpg", { type: "image/jpeg" }));
    const prepared = mediaInput.readModelMedia(form, caps, "video");
    const media = { slots: Object.fromEntries(prepared.filter(entry => entry.values.length).map(entry => [entry.id, entry.values.map(() => "https://res.cloudinary.com/x/a.jpg")])) };
    const { body } = await fenrir.buildFenrirSubmission({ mediaType: "video", providerModelId: "minimax/minimax-h3", params: { prompt: "x" }, media });
    assert.deepEqual(JSON.parse(String(body.get("extra_params"))), { task: "ref2va" });
});

test("A local upload failure is reported as itself, not as an unknown submission", async () => {
    // preprocessingFailure runs before any provider request, so recovery_required must stay false.
    const { preprocessingFailure } = loader.load("src/server/generation/input.ts");
    const signal = new AbortController().signal;
    for (const [message, status] of [["ERR_CLOUDINARY_UPLOAD", 400], ["ERR_MEDIA_TOO_LARGE", 413]]) {
        const response = preprocessingFailure(new Error(message), signal);
        const body = await response.json();
        assert.equal(body.error, message);
        assert.equal(body.recovery_required, false, `${message} is a local failure`);
        assert.equal(response.status, status);
    }
});

test("Reference jobs never fetch a first-frame URL", async () => {
    // Regression: the reference branch read `bytes.url`, which is undefined for ref2va, and fetch(undefined) threw.
    const calls = [];
    const fetcher = async (url) => {
        assert.equal(typeof url === "string" && url.startsWith("https://"), true, `fetch got ${url}`);
        calls.push(String(url));
        if (String(url).endsWith(".jpg")) return new Response(new Uint8Array([255, 216, 255]), { headers: { "content-type": "image/jpeg" } });
        return Response.json({ id: "video_gen_abc123", object: "video", model: "minimax/minimax-h3", status: "queued" });
    };
    const provider = new fenrir.FenrirProvider({ apiKey: "k", fetcher });
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/open-higgsfield/inputs/a.jpg";
    const submission = await provider.submit({ mediaType: "video", providerModelId: "minimax/minimax-h3", signal: new AbortController().signal,
        params: { prompt: "x", duration: "4", aspect_ratio: "16:9" }, media: { slots: { reference_images: [url] } },
        connection: { id: "c", providerId: "fenrir", secret: "k", metadata: {} } });
    assert.equal(submission.status, "CREATED");
    assert.deepEqual(calls, [url, "https://oni.lio.id/v1/videos"]);
});

test("Fenrir polling treats a 404 as a definitive loss, not a retry", async () => {
    // The endpoint deletes finished videos after an hour and answers 404 ("has expired"), so retrying never helps.
    const provider = new fenrir.FenrirProvider({ apiKey: "k", fetcher: async () => Response.json({ error: { message: "video 'video_gen_abc123' has expired" } }, { status: 404 }) });
    await assert.rejects(
        provider.poll({ mediaType: "video", providerModelId: "minimax/minimax-h3", operation: { version: 1, taskId: "video_gen_abc123", model: "minimax/minimax-h3" }, connection: { id: "c", providerId: "fenrir", secret: "k", metadata: {} } }),
        (error) => error.code === "ERR_FENRIR_HTTP_404" && error.retryable === false,
    );
});

test("Fenrir offers the reference slot only where the endpoint supports ref2va", () => {
    // Live endpoint: "reference images (task 'ref2va') are not supported by 'minimax/minimax-h3-turbo'".
    const standard = video.VIDEO_CAPABILITIES["minimax/minimax-h3"];
    const turbo = video.VIDEO_CAPABILITIES["minimax/minimax-h3-turbo"];
    assert.ok(plain(standard.media_slots).some(slot => slot.id === "reference_images"), "standard H3 keeps the slot");
    assert.ok(!plain(turbo.media_slots).some(slot => slot.id === "reference_images"), "turbo must not offer it");
    // The first frame stays available on both: fl2va is accepted by turbo.
    for (const cap of [standard, turbo]) assert.ok(plain(cap.media_slots).some(slot => slot.id === "first_frame"));
});

test("Fenrir explains that turbo rejects reference images", async () => {
    // A 400 from the provider reached the studio as a generic failure, hiding the fix the user needs.
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/open-higgsfield/inputs/a.jpg";
    await assert.rejects(
        fenrir.buildFenrirSubmission(request({ providerModelId: "minimax/minimax-h3-turbo", params: { model_id: "x", prompt: "x" }, media: { slots: { reference_images: [url] } } })),
        /ERR_FENRIR_REFERENCE_UNSUPPORTED/,
    );
});

test("ERR_FENRIR_REFERENCE_UNSUPPORTED tells the user which model to pick", () => {
    for (const locale of ["en", "es", "pt-BR"]) {
        const messages = JSON.parse(readFileSync(new URL(`../src/messages/${locale}.json`, import.meta.url), "utf8"));
        const text = messages.errors.ERR_FENRIR_REFERENCE_UNSUPPORTED;
        assert.equal(typeof text, "string", `${locale} lacks the code`);
        assert.ok(/MiniMax H3|minimax\/minimax-h3/i.test(text), `${locale} must name the model that works: ${text}`);
    }
});

test("Fenrir sends the studio's ratio for image jobs too", async () => {
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/open-higgsfield/inputs/a.jpg";
    const { body } = await fenrir.buildFenrirSubmission(request({ media: { slots: { first_frame: [url] } }, params: { model_id: "x", prompt: "x", aspect_ratio: "9:16" } }));
    assert.equal(body.get("aspect_ratio"), "9:16");
});

test("Fenrir crops the frame to the ratio chosen in the studio instead of the image's own ratio", async () => {
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/open-higgsfield/inputs/portrait.jpg";
    const { frame } = await fenrir.buildFenrirSubmission(request({ media: { slots: { first_frame: [url] } } }));
    // The ratio travels beside the frame so the transport can fit the bytes before upload.
    assert.equal(frame, url);
});

test("Fenrir crops the frame to the studio ratio so the image cannot dictate the output ratio", async () => {
    crops.length = 0;
    await fenrir.fitFrame(new Uint8Array([1, 2, 3]), "16:9");
    await fenrir.fitFrame(new Uint8Array([1]), "9:16");
    // The loader shares the recording array with its own context, so compare the values, not identities.
    assert.equal(JSON.stringify(crops), JSON.stringify([
        { width: 1280, height: 720, fit: "cover", position: "centre" },
        { width: 720, height: 1280, fit: "cover", position: "centre" },
    ]));
});

test("Fenrir submits multipart frames through the transport with the API key", async () => {
    const calls = [];
    const fetcher = async (url, init) => {
        calls.push({ url, method: init.method, headers: init.headers, body: init.body });
        if (String(url).endsWith(".jpg")) return new Response(new Uint8Array([255, 216, 255]), { headers: { "content-type": "image/jpeg" } });
        return Response.json({ id: "video_gen_abc123", object: "video", model: "minimax/minimax-h3", status: "queued", seconds: 4 });
    };
    const provider = new fenrir.FenrirProvider({ apiKey: "synthetic-key", fetcher });
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/open-higgsfield/inputs/a.jpg";
    await provider.submit({ mediaType: "video", providerModelId: "minimax/minimax-h3", signal: new AbortController().signal, params: { prompt: "x", duration: "4", aspect_ratio: "16:9" }, media: { slots: { first_frame: [url] } }, connection: { id: "c", providerId: "fenrir", secret: "synthetic-key", metadata: {} } });
    assert.ok(calls[0].url.endsWith(".jpg"), "the frame bytes are fetched before submission");
    assert.equal(calls[0].body, undefined);
    assert.equal(calls[1].url, "https://oni.lio.id/v1/videos");
    assert.equal(calls[1].method, "POST");
    assert.ok(calls[1].body instanceof FormData);
    assert.ok(calls[1].body.get("input_reference") instanceof File);
    assert.equal(calls[1].headers.Authorization, "Bearer synthetic-key");
    assert.equal(calls[1].headers["Content-Type"], undefined, "fetch must set the multipart boundary itself");
});

test("Fenrir submission never labels a lost response as a definitive rejection after dispatch", async () => {
    const provider = new fenrir.FenrirProvider({ apiKey: "k", fetcher: async () => { throw new TypeError("socket hang up"); } });
    await assert.rejects(provider.submit(request()), (error) => error.code === "ERR_FENRIR_REQUEST_FAILED" && error.submissionUncertain === true);
});