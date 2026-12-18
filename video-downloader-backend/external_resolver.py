"""External third-party resolver client (Nayan-Downloader-style).

This mirrors the architecture observed in the Nayan Downloader Android app:
instead of extracting video formats locally, send the source URL to a
third-party resolver service and get back a direct media link / token.

IMPORTANT CAVEATS (read before enabling):
- ytdownloader.tech is an unofficial, undocumented third-party service.
  Nothing here is guaranteed: the host, its endpoints, its request/response
  shape, its uptime, and its terms of use can all change or disappear
  without notice, and we have no control or support relationship with it.
- This client is OFF by default. It only activates for a given platform
  when remote_config's "resolvers" section provides a base_url for that
  platform AND the local extractor fails/doesn't cover it. This keeps the
  existing yt-dlp path as the primary, more reliable route.
- We never forward cookies, API keys, or any user secrets to the external
  host. We only ever send the public video URL the user pasted.
"""

from __future__ import annotations

import json
import logging
import time
import urllib.request
from urllib.error import HTTPError, URLError

import remote_config

logger = logging.getLogger("video_extractor.external_resolver")

REQUEST_TIMEOUT = 10.0


def _get_resolver_config(platform: str) -> dict | None:
    config = remote_config.get_config()
    resolvers = config.get("resolvers", {})
    entry = resolvers.get(platform)
    if isinstance(entry, dict) and entry.get("base_url"):
        return entry
    return None


def _http_get_json(url: str) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": "video-downloader-backend/1.0"})
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
        if resp.status != 200:
            raise RuntimeError(f"HTTP {resp.status}")
        raw = resp.read(1024 * 256)  # cap response size defensively
    return json.loads(raw.decode("utf-8", errors="replace"))


def resolve_youtube(source_url: str) -> dict | None:
    """Try the ytdownloader.tech-style resolve flow, Nayan-fashion:
    api/resolve?url=... -> {token, ...} -> media served from api/file / api/mp3.

    Returns a dict shaped like our normal extract response, or None if the
    resolver isn't configured / didn't return something usable. Raises on
    hard network errors so the caller can log + fall back.
    """
    resolver = _get_resolver_config("youtube")
    if not resolver:
        return None

    base_url = str(resolver["base_url"]).rstrip("/")
    resolve_path = str(resolver.get("resolve_path", "/api/resolve"))

    from urllib.parse import quote

    resolve_url = f"{base_url}{resolve_path}?url={quote(source_url, safe='')}"

    try:
        data = _http_get_json(resolve_url)
    except (HTTPError, URLError, TimeoutError, ValueError, RuntimeError, OSError) as exc:
        logger.warning("External resolver (youtube) failed: %s", exc)
        raise

    token = data.get("token")
    if not token:
        logger.info("External resolver (youtube) returned no token; nothing usable.")
        return None

    file_path = str(resolver.get("file_path", "/api/file"))
    mp3_path = str(resolver.get("mp3_path", "/api/mp3"))

    medias = [
        {
            "format_id": "external-video",
            "url": f"{base_url}{file_path}?token={token}",
            "ext": "mp4",
            "quality": data.get("quality") or "Standard",
            "resolution": data.get("resolution") or "Unknown",
            "height": data.get("height"),
            "width": data.get("width"),
            "filesize": data.get("filesize"),
            "vcodec": "unknown",
            "acodec": "unknown",
            "source": "external_resolver",
        },
        {
            "format_id": "external-audio",
            "url": f"{base_url}{mp3_path}?token={token}",
            "ext": "mp3",
            "quality": "320kbps",
            "resolution": "Audio",
            "height": None,
            "width": None,
            "filesize": None,
            "vcodec": "none",
            "acodec": "mp3",
            "source": "external_resolver",
        },
    ]

    return {
        "title": str(data.get("title") or "Video")[:300],
        "author": data.get("author"),
        "thumbnail": data.get("thumbnail"),
        "duration": data.get("duration"),
        "platform": "Youtube",
        "medias": medias,
        "resolved_via": "external_resolver",
    }
