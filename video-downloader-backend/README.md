# Video Downloader Backend — Nayan APK system

Resolver backend for the web Video Saver, mirroring the routing statically
observed in Nayan Downloader v1.0.7 (`com.nayan.videodownloader`):

| Platform | APK flow | Here |
| --- | --- | --- |
| Facebook / Instagram / X / Pinterest / Threads / Likee | `GET {apiBase}/alldown?url=` → `data.low` / `data.high` | Same, plus self-hosted mbasic scraper fallback for Facebook |
| YouTube | `POST ytdownloader.tech/api/resolve` → `prepared["video:<height>"]`, `audio:140` MP3, `m4a:140` | Same, with in-memory cache |
| TikTok | `GET {apiBase}/tikdown?url=`, 3 attempts 2s apart, `data.video` + `data.images` | Same |
| TeraBox | `GET {vpsBase}/nayan/iterav3?url=` → `videos[]` | Same, with API-base fallback |

`apiBase` order matches the APK: remote-config `api.vpsUrl` first, then
`https://nayan-video-downloader.vercel.app`.

## Endpoints

- `GET /health`
- `GET /extract?url=<encoded public video URL>` with header `x-api-key: <API_KEY>`

Response: `{title, author, thumbnail, duration, platform, images, medias[]}`
where each media is `{format_id, url, ext, quality, filesize, height, ...}`.
The web app (`web/src/app/api/video-downloader`) proxies this in its default
"Nayan System" mode; RapidAPI remains available as the second mode.

## Configuration

Environment variables:

- `API_KEY` (required) — must match the web app's `SELF_API_KEY`
- `REMOTE_CONFIG_URL` (optional) — URL of `web/public/config.json` as deployed,
  e.g. `https://<your-domain>/config.json`. Lets `api.vpsUrl`, resolver
  bases/paths, retry and maintenance change without a redeploy.

Web app environment: `RENDER_API_URL` (this service's origin) and
`SELF_API_KEY`.

## Deliberate differences from the APK

Static analysis found the APK also reports a raw Android ID + device model to
its VPS, permits cleartext HTTP to a hard-coded IP, and installs self-updates
from an unsigned remote config. None of that is replicated here: no device
identifiers are collected, resolver bases must be HTTPS, and there is no
self-update mechanism. Only the public URL the user pastes is sent to the
third-party resolvers.

## Tests

```bash
python3 -m unittest test_resolvers -v
```

No network is used by the tests; resolver HTTP calls are mocked.
