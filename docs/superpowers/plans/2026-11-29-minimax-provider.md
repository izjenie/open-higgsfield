# MiniMax Direct Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `minimax` provider that talks to `api.minimax.io` directly for image generation/editing and for video (text, first/last frame, and reference-to-video, which is video-to-video).

**Architecture:** Follow the existing provider shape exactly as Fenrir and Toapis do it: a capability catalog file, a provider class implementing `GenerationProvider` (`submit`/`poll`), a provider definition entry, a registry entry and a `ProviderId`. Image endpoints are synchronous and return `COMPLETED` straight from `submit`; video submits a task and polls `/v2/query/video_generation/{id}`.

**Tech Stack:** TypeScript, Next.js server modules, `FormData`/`Blob`, existing `createProviderTransport`, existing media upload helpers, `node:test` suites under `scripts/verify-*.mjs`.

**Spec:** `docs/superpowers/specs/2026-11-29-minimax-provider-design.md`

## Global Constraints

- Provider id is exactly `minimax`; model ids are exactly `MiniMax-H3-Image` and `MiniMax-H3`.
- Base URL is `https://api.minimax.io`; auth is `Authorization: Bearer <key>`.
- Image endpoints: `POST /v1/images/generations`, `POST /v1/images/edits`, synchronous.
- Video endpoints: `POST /v2/video_generation`, `GET /v2/query/video_generation/{task_id}`.
- Video duration is an integer 4–15; prompt ≤ 7000 characters; images ≤ 9, videos ≤ 3, audio ≤ 3, mixed ≤ 12.
- Frame roles (`first_frame`, `last_frame`) and reference roles must never be mixed in one request.
- `size: "WxH"` must never be sent together with `aspect_ratio` or `area`.
- Every remote asset reaches MiniMax as a public https URL; local uploads go through the existing storage upload path.
- Error codes are prefixed `ERR_MINIMAX_`.
- No em dashes or en dashes in user-facing copy; plain sentences.
- Never commit secrets; the API key lives in `.env.local` or the encrypted connection store only.

## Review Focus

- A user attaches a video and an image together: the request must use reference roles only, never `first_frame` (the API rejects a mix; the user expects the video to be used).
- A user attaches 10 reference images to video: the API caps at 9, so it must fail before any paid submit with a clear code.
- A user picks `size: 1920x1080` and also `area: 2K` on images: the API answers 400, so the provider must reject locally first.
- A user's uploaded video is larger than 50 MB or shorter than 2 s: the API rejects it, so the provider must check before submitting.
- An image edit returns `data[].error` for one item while others succeed: the result must not report a partial batch as a complete success.

---

### Task 1: Provider plumbing and image capabilities

**Files:**
- Modify: `src/providers/types.ts` (add `"minimax"` to `ProviderId`)
- Modify: `src/providers/definitions.ts` (add the minimax definition)
- Create: `src/server/catalog/minimax.ts`
- Modify: `src/server/catalog/video.ts` and `src/server/catalog/image.ts` to include the new catalog entries the way `fenrir`/`toapis` are included
- Modify: `src/features/providers/components/ProviderMark.tsx` (add a mark entry)
- Create: `scripts/verify-minimax-models.mjs`

**Interfaces:**
- Produces: `MINIMAX_IMAGE_MODEL = "MiniMax-H3-Image"`, `MINIMAX_VIDEO_MODEL = "MiniMax-H3"`, `MINIMAX_AREA_LEVELS = ["1K","2K","4K"]` (default `1K`), `MINIMAX_VIDEO_RATIOS = ["21:9","16:9","4:3","1:1","3:4","9:16","adaptive"]`, `MINIMAX_MAX_PROMPT = 7000`, `MINIMAX_IMAGE_CAPABILITIES: Record<string, ImageModelCapability>`, `MINIMAX_VIDEO_CAPABILITIES: Record<string, ModelCapabilities>`.

- [ ] **Step 1: Write the failing test**

Create `scripts/verify-minimax-models.mjs` with the loader setup used by `scripts/verify-fenrir-models.mjs` and this first test:

```js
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
    assert.deepEqual(plain(video.aspect_ratio.options).map(option => option[0]).includes("adaptive"), true);
});
```

- [ ] **Step 1b: Pin the cheap default**

Add to the same test file:

```js
test("MiniMax images default to the cheapest area level", () => {
    const area = imageCatalog.IMAGE_CAPABILITIES["MiniMax-H3-Image"].custom_fields.find(field => field.id === "area");
    assert.equal(area.default, "1K");
    assert.deepEqual(plain(area.options), ["1K", "2K", "4K"]);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/verify-minimax-models.mjs`
Expected: FAIL, the loader cannot resolve `src/server/catalog/minimax.ts`

- [ ] **Step 3: Implement the catalog and provider wiring**

Add `"minimax"` to `ProviderId`. Create `src/server/catalog/minimax.ts` exporting the constants listed under Interfaces and the two capability records, matching the shape of `src/server/catalog/fenrir.ts` (image model uses `ImageModelCapability`, video uses `ModelCapabilities` with `provider_mode: "video"`). Register both records in `src/server/catalog/image.ts` and `video.ts` where other provider catalogs merge. Add the definition to `PROVIDER_DEFINITIONS` with `mediaTypes: ["image", "video"]`, `docsUrl: "https://platform.minimax.io/docs/guides/video-generation"`, `discovery: "manual"`, `envKeys: ["MINIMAX_API_KEY"]`.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test scripts/verify-minimax-models.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/providers/types.ts src/providers/definitions.ts src/server/catalog/minimax.ts src/server/catalog/image.ts src/server/catalog/video.ts src/features/providers/components/ProviderMark.tsx scripts/verify-minimax-models.mjs
git commit -m "feat(minimax): add provider definition and model capabilities"
```

---

### Task 2: Image generation and edit requests

**Files:**
- Create: `src/server/providers/minimax.ts`
- Modify: `src/server/providers/registry.ts` (register `["minimax", new MinimaxProvider()]`)
- Test: `scripts/verify-minimax-models.mjs`

**Interfaces:**
- Consumes: `MINIMAX_IMAGE_CAPABILITIES`, `MINIMAX_AREA_LEVELS` from Task 1.
- Produces: `export function buildMinimaxImageRequest(request: ProviderGenerationRequest): { path: string; body: Json }` and `export class MinimaxProvider implements GenerationProvider`.

- [ ] **Step 1: Write the failing tests**

```js
test("MiniMax builds a text-to-image body without reference fields", () => {
    const { path, body } = minimax.buildMinimaxImageRequest({ mediaType: "image", providerModelId: "MiniMax-H3-Image", params: { prompt: "a cat", size: "1024x1024" }, media: { slots: {} } });
    assert.equal(path, "/v1/images/generations");
    assert.deepEqual(plain(body), { model: "MiniMax-H3-Image", prompt: "a cat", size: "1024x1024", n: 1, response_format: "url" });
});

test("MiniMax builds an edit body with one reference per image and keeps the order", () => {
    const url = "https://res.cloudinary.com/cv743qwn/image/upload/v1/a.jpg";
    const { path, body } = minimax.buildMinimaxImageRequest({ mediaType: "image", providerModelId: "MiniMax-H3-Image", params: { prompt: "replace cat with dog", size: "auto", aspect_ratio: "16:9", field_values: { area: "2K" } }, media: { slots: { reference_images: [url, url] } } });
    assert.equal(path, "/v1/images/edits");
    assert.deepEqual(plain(body.images), [{ image_url: url }, { image_url: url }]);
    assert.equal(body.size, "auto");
    assert.equal(body.aspect_ratio, "16:9");
    assert.equal(body.area, "2K");
});

test("MiniMax rejects size combined with aspect_ratio or area, and more than sixteen references", () => {
    assert.throws(() => minimax.buildMinimaxImageRequest({ mediaType: "image", providerModelId: "MiniMax-H3-Image", params: { prompt: "x", size: "1024x1024", aspect_ratio: "16:9" }, media: { slots: {} } }), /ERR_MINIMAX_SIZE_CONFLICT/);
    assert.throws(() => minimax.buildMinimaxImageRequest({ mediaType: "image", providerModelId: "MiniMax-H3-Image", params: { prompt: "x" }, media: { slots: { reference_images: Array.from({ length: 17 }, () => "https://e.com/a.jpg") } } }), /ERR_MINIMAX_REFERENCE_COUNT/);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/verify-minimax-models.mjs`
Expected: FAIL, `minimax.buildMinimaxImageRequest` is not a function

- [ ] **Step 3: Implement `buildMinimaxImageRequest` and the image half of `MinimaxProvider`**

`submit` posts the built body through `createProviderTransport("MINIMAX", "submit", …)`, then returns `{ status: "COMPLETED", assets: data.filter(item => item.url).map(item => ({ url: item.url, mimeType: image/jpeg })) }`. If any `data[]` item carries `error`, throw `ERR_MINIMAX_PARTIAL_RESULT` instead of returning a partial success. `poll` throws `ERR_MINIMAX_OPERATION` for image tasks, since they never poll.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test scripts/verify-minimax-models.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/providers/minimax.ts src/server/providers/registry.ts scripts/verify-minimax-models.mjs
git commit -m "feat(minimax): image generation and editing"
```

---

### Task 3: Video request modes and polling

**Files:**
- Modify: `src/server/providers/minimax.ts`
- Test: `scripts/verify-minimax-models.mjs`

**Interfaces:**
- Consumes: capabilities from Task 1.
- Produces: `export function buildMinimaxVideoRequest(request: ProviderGenerationRequest): { body: Json }` and `poll` support for operation `{ version: 1; taskId: string }`.

- [ ] **Step 1: Write the failing tests**

```js
test("MiniMax builds text, frame and reference video bodies with the right roles", () => {
    const text = minimax.buildMinimaxVideoRequest(videoRequest({})).body;
    assert.deepEqual(plain(text.content), [{ type: "text", text: "a lantern" }]);
    const frames = minimax.buildMinimaxVideoRequest(videoRequest({ slots: { first_frame: ["https://e.com/a.jpg"], last_frame: ["https://e.com/b.jpg"] } })).body;
    assert.deepEqual(plain(frames.content.map(item => item.role ?? "text")), ["text", "first_frame", "last_frame"]);
    const refs = minimax.buildMinimaxVideoRequest(videoRequest({ slots: { reference_images: ["https://e.com/a.jpg"], reference_videos: ["https://e.com/v.mp4"], reference_audios: ["https://e.com/a.mp3"] } })).body;
    assert.deepEqual(plain(refs.content.map(item => item.role ?? "text")), ["text", "reference_image", "reference_video", "reference_audio"]);
    assert.equal(refs.ratio, "adaptive");
});

test("MiniMax refuses to mix frame and reference roles before submitting", () => {
    assert.throws(() => minimax.buildMinimaxVideoRequest(videoRequest({ slots: { first_frame: ["https://e.com/a.jpg"], reference_videos: ["https://e.com/v.mp4"] } })), /ERR_MINIMAX_ROLE_MIXED/);
});

test("MiniMax maps poll statuses and downloads the finished clip", async () => {
    const fetcher = async (url) => String(url).includes("/content")
        ? new Response(new Uint8Array([0, 0, 0, 24]), { headers: { "content-type": "video/mp4" } })
        : Response.json({ task: { id: "t1", status: "succeeded", content: { url: "https://cdn.example.com/out.mp4" } } });
    const provider = new minimax.MinimaxProvider({ apiKey: "k", fetcher });
    const polled = await provider.poll({ mediaType: "video", providerModelId: "MiniMax-H3", operation: { version: 1, taskId: "t1" }, connection: { id: "c", providerId: "minimax", secret: "k", metadata: {} } });
    assert.equal(polled.status, "COMPLETED");
    assert.equal(polled.assets[0].data.byteLength, 4);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/verify-minimax-models.mjs`
Expected: FAIL, `buildMinimaxVideoRequest` is not defined

- [ ] **Step 3: Implement `buildMinimaxVideoRequest`, `submit` for video and `poll`**

Build `content[]` as text first, then media items in slot order with the documented roles; set `duration`, `resolution`, `ratio` (force `adaptive` when any media is present), `generate_audio`. Reject mixed roles, counts over 9/3/3 or 12 total, duration outside 4–15, prompt over 7000. `submit` posts to `/v2/video_generation` and returns `{ status: "CREATED", operation: { version: 1, taskId }, providerTaskId }`. `poll` reads `task.status`: `queued|running` → `IN_PROGRESS`; `failed` → `FAILED` with `task.error.code ?? "ERR_MINIMAX_TASK_FAILED"`; `succeeded` → download `task.content.url` as a bounded asset (200 MB cap, `video/*`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test scripts/verify-minimax-models.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server/providers/minimax.ts scripts/verify-minimax-models.mjs
git commit -m "feat(minimax): video generation, first frame and reference video"
```

---

### Task 4: Error copy and live smoke check

**Files:**
- Modify: `src/messages/en.json`, `es.json`, `pt-BR.json`
- Test: `scripts/verify-minimax-models.mjs`

**Interfaces:**
- Consumes: error codes from Tasks 2 and 3.

- [ ] **Step 1: Write the failing test**

```js
test("MiniMax error codes that users can hit are translated in every locale", () => {
    for (const locale of ["en", "es", "pt-BR"]) {
        const messages = JSON.parse(readFileSync(new URL(`../src/messages/${locale}.json`, import.meta.url), "utf8"));
        for (const code of ["ERR_MINIMAX_HTTP_401", "ERR_MINIMAX_HTTP_400", "ERR_MINIMAX_ROLE_MIXED"]) {
            assert.ok(typeof messages.errors[code] === "string", `${locale} lacks ${code}`);
        }
    }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test scripts/verify-minimax-models.mjs`
Expected: FAIL with "en lacks ERR_MINIMAX_HTTP_401"

- [ ] **Step 3: Add the copy**

Add the three codes in all locales, naming the fix: check the API key for 401, one size mode at a time for 400, and "use either a first frame or reference media, not both" for the mixed roles.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test scripts/verify-minimax-models.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/messages/en.json src/messages/es.json src/messages/pt-BR.json scripts/verify-minimax-models.mjs
git commit -m "feat(minimax): explain the errors users will hit"
```

---

### Task 5: Live verification from the studio

**Files:** none (verification only)

- [ ] **Step 1: Run the full local gates**

Run: `npx tsc --noEmit && npm test && npx next build`
Expected: typecheck clean, all tests pass, build exit 0

- [ ] **Step 2: Connect the provider**

Start the studio with `npm run dev:fresh`, open Providers, add a MiniMax connection with the key from `.env.local`, and confirm the health check succeeds.

- [ ] **Step 3: Generate one image and one edit**

Text-to-image at the default 1K 16:9, then an edit with two reference images. Expected: both finish without polling, results appear in the grid.

- [ ] **Step 4: Generate one video and one video-to-video**

Text-to-video at 768P, then a reference run with a previously generated clip as `reference_video` plus one `reference_image`, ratio adaptive. Expected: both reach `COMPLETED` and the clips download into storage.

- [ ] **Step 5: Record the evidence**

Note the four task ids and outcomes in the PR-less branch commit message for `feat/minimax`, then commit any doc update that came out of the run.

```bash
git add docs/
git commit -m "docs(minimax): record live verification results"
```