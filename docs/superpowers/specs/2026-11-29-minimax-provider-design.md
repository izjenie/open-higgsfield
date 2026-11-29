# MiniMax provider (direct): images, video, video-to-video

Date: 2026-11-29
Branch: `feat/minimax`
Status: draft for approval

## Intent and why

Until now every MiniMax capability went through Fenrir, which turned out to accept
text-to-video, silently ignore image links, and not support reference video at all.
MiniMax exposes its own API, and a direct provider can use all of it: text-to-image,
image editing with up to 16 references, video with first/last frame, and
reference-to-video, which is the video-to-video path.

Everything below was verified against `https://api.minimax.io` with a live key on
2026-11-29 before writing this document.

## Goal

A new provider `minimax` in the existing provider framework, next to Fenrir:

- images: text-to-image and image editing (1–16 reference images)
- video: text-to-video, image-to-video (first and/or last frame), reference-to-video
  (reference images, videos and audio together) - reference-to-video is the
  video-to-video mode the user asked for

## Non-goals

- Speech/TTS, voice cloning and text models. The user asked for visual only; audio only
  appears as a reference input to video.
- Preview images, masked edits and transparent backgrounds: the API does not support them.
- Polling redesign, new worker modes, or changes to the Fenrir provider.

## Constraints (measured, not assumed)

| Item | Fact |
| --- | --- |
| Images | `POST /v1/images/generations` and `/v1/images/edits`, **synchronous**, returns `data[].url` |
| Image refs | up to 16, JPEG/PNG/WEBP/HEIC/HEIF, ≤64 MiB each |
| Image size | `size: "WIDTHxHEIGHT"` OR `aspect_ratio` + `area`; mixing them is a 400 |
| Video | `POST /v2/video_generation` → `{ task_id }`, asynchronous |
| Video poll | `GET /v2/query/video_generation/{task_id}` → `task.status` `queued`/`running`/`succeeded`/`failed`, URL in `task.content.url` |
| Video modes | `content[]` items with `type` (`text`/`image_url`/`video_url`/`audio_url`) and `role` (`first_frame`, `last_frame`, `reference_image`, `reference_video`, `reference_audio`) |
| Video limits | 768P/2K, duration 4–15 integer seconds, ≤9 images, ≤3 videos, ≤3 audio, ≤12 files mixed, video ≤50 MB and 2–15 s |
| Dispatch | remote inputs must be public URLs; a local upload is pushed to storage first (Cloudinary today) |
| Auth | `Authorization: Bearer <key>`; one API key per connection |

Measured runs: text-to-image 200; edit with 2 images 200; text-to-video `succeeded` in
72 s; image + `reference_video` `succeeded` in 152 s with `usage.input_seconds: 4`.

## Decisions taken by the user

1. Scope: the four items above (images, video, reference video, audio-as-reference).
2. Credential: a **new provider with a saved connection** in Providers, like Fenrir;
   `MINIMAX_API_KEY` stays an env fallback.
3. Spend: verification calls to the paid API are allowed as needed.
4. Reference video source: generated videos in the app **and** local uploads
   (uploaded through storage to get a public URL).

## Design

### Provider id and definition

`minimax` added to `ProviderId`, `PROVIDER_DEFINITIONS` (`mediaTypes: ["image", "video"]`,
`secretKind: "api-key"`, `envKeys: ["MINIMAX_API_KEY"]`, multi-connection), to the
registry, and to the provider mark.

Two models, following the existing capability shape:

- `MiniMax-H3-Image` - image group `MiniMax`, slots `reference_images` (image, 1–16,
  optional: with none it is text-to-image), plus custom fields for `area` (1K/2K/4K) and
  `response_format`.
- `MiniMax-H3` - video group `MiniMax`, slots `first_frame`, `last_frame`,
  `reference_images` (≤9), `reference_videos` (≤3), `reference_audios` (≤3), plus custom
  field `generate_audio` (default on) and `ratio` including `adaptive`.

The endpoint rejects mixing frame roles with reference roles, so the capability layer
documents it and the provider enforces it before submitting.

### Request building

- Image generation/edit are synchronous: the provider returns `COMPLETED` with assets
  fetched by the existing asset path, so the UI gets a result without polling.
- Video submits `content[]` built from the slots: text item first, then each media item
  with its role; `duration`, `resolution`, `ratio`, `generate_audio` at the top level.
- Every remote asset goes through the existing `media-input` upload path so MiniMax
  always receives https URLs.

### Polling and download

`poll` maps `task.status` to the framework statuses; on `succeeded` it downloads
`task.content.url` as a bounded video asset (same limits as Fenrir: 200 MB cap).
`failed` maps to a terminal failure using `task.error.code` when present.

### Errors

Prefixed codes `ERR_MINIMAX_*` for validation (unsupported parameter, count limits,
mixed roles, prompt length) and `ERR_MINIMAX_HTTP_<status>` for upstream rejections.
The two codes users will actually hit get translations in en/es/pt-BR: a 401 (bad key)
and a 400 from the edit endpoint (too many references / bad size combination).

### Tests

One suite `scripts/verify-minimax-models.mjs` in the existing style:

- capability contract for both models (slots, limits, fields)
- text-to-image body shape, and edit body with N references and their requested size
- video body for each mode: text, first frame, first+last, reference set
- rejection tests: mixed frame/reference roles, more than the documented counts,
  duration outside 4–15, prompt over 7000, `size` together with `aspect_ratio`
- polling: `succeeded` with content URL, `failed` with an error code, unknown status
- a live smoke test that is skipped unless `MINIMAX_API_KEY` is set

### Verification before merge

Typecheck, the full suite, `next build`, then one live run per mode from the studio UI:
text-to-image, edit with 2 images, text-to-video, first-frame video, and
video-to-video with a generated clip as `reference_video`.

## What is left to the builder

- exact wording of labels and descriptions in the three locales
- whether `response_format: b64_json` should be offered at all (URL is enough, and b64
  duplicates transfer cost) - suggested: do not offer it, the URL is fetched server-side
- default `area` is `1K` (cheapest; the user asked for the lower cost default) and default `ratio` is `16:9`, `adaptive` only
  when a reference/frame is present)