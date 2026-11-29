# MiniMax provider: live verification

Run on 2026-11-29 against `https://api.minimax.io` from the studio API, one call per mode.

| Mode | Task | Result |
| --- | --- | --- |
| Text to image, 1K square | `87a10718-6fdb-4d38-bb81-6cb853533715` | COMPLETED, one image in `downloads/images` |
| Edit with two reference pictures (portrait + dinner scene) | `0d8df8a9-cf5d-4d73-a31f-691b97401597` | COMPLETED, both pictures combined in the sketch |
| Text to video, 768P, adaptive off | `1ae4b2d6-ce96-4a4d-a11d-bf857e5519fa` | COMPLETED, apple clip in `downloads/videos` |
| Video to video (reference video + reference image) | `8cd3cccd-2798-4e8a-bc2e-e82fc2d6ee28` | COMPLETED in about 200 s, clip in `downloads/videos` |

Notes:

- Images finish synchronously; the studio shows them without polling, as designed.
- Video polls every 10 s and downloads `task.content.url`; the 10 s cadence is the existing poller, not a
  MiniMax limit.
- The video-to-video run used a public clip URL as `reference_videos` and a public image as
  `reference_images`; the request carried `ratio: adaptive` automatically because media was present.
- The API key in `.env.local` was two characters short after being pasted; four modes failed with
  `ERR_MINIMAX_HTTP_401` until the full key was restored. A 401 now carries its own message.