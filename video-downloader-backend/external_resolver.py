"""External third-party resolver client (Nayan-Downloader-style).

This mirrors the architecture observed in the Nayan Downloader Android app:
the backend does not extract/scrape video data itself. Instead, for each
platform it sends the source URL to a third-party resolver host (configured
remotely via remote_config's "resolvers" section) and gets back a token /
direct media URL. This is now the PRIMARY path for every supported
platform (youtube, tiktok, facebook, instagram, terabox) — there is no
local yt-dlp fallback, matching Nayan's architecture exactly.

IMPORTANT CAVEATS (read before relying on this in production):
- Every resolver host here is a third-party service outside our control.
  We don't operate it, don't know its uptime/rate limits/terms, and it can
  change its response shape or disappear without notice.
- Nothing is hardcoded: every platform's host/paths come from remote_config
  (your own config.json), the same way Nayan's app pulls them from
  config.json on GitHub. If a platform has no resolver configured, that
  platform simply does not work until you add one.
- We only ever send the public video URL the user pasted — no cookies, no
  API keys, no user secrets are forwarded to these third-party hosts.
- Facebook/Instagram had no clear resolver endpoint visible in the Nayan
  APK's strings; if you don't have a real resolver for them, leave them
  unconfigured (they'll return a clear "not configured" error rather than
  silently failing).
"""

from __future__ import annotations

import json
import logging
import time
import urllib.request
from urllib.error import HTTPError, URLError
from urllib.parse import quote

import remote_config

logger = logging.getLogger("video_extractor.external_resolver")

REQUEST_TIMEOUT = 10.0

# extractor_key-ish substrings -> resolver config key in remote_config's
# "resolvers" section. Mirrors isYouTube/isTikTok/isTerabox-style detection
# in the Nayan app, just done on the URL instead of a library extractor.
PLATFORM_MATCHERS = [
    ("youtube", ("youtube.com", "youtu.be")),
    ("tiktok", ("tiktok.com",)),
    ("terabox", ("terabox.com", "1024terabox.com", "teraboxapp.com")),
    ("facebook", ("facebook.com", "fb.watch")),
    ("instagram", ("instagram.com",)),
]


class ResolverError(RuntimeError):
    """Raised when the external resolver is unusable for this request."""


class ResolverNotConfigured(ResolverError):
    pass


def detect_platform(source_url: str) -> str | None:
    url_lower = source_url.lower()
    for platform, needles in PLATFORM_MATCHERS:
        if any(needle in url_lower for needle in needles):
            return platform
    return None


def _get_resolver_config(platform: str) -> dict:
    config = remote_config.get_config()
    resolvers = config.get("resolvers", {})
    entry = resolvers.get(platform)
    if not isinstance(entry, dict) or not entry.get("base_url"):
        raise ResolverNotConfigured(
            f"No resolver configured for '{platform}'. Add resolvers.{platform}.base_url to config.json."
        )
    return entry


def _http_get_json(url: str) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": "video-downloader-backend/1.0"})
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
        if resp.status != 200:
            raise RuntimeError(f"HTTP {resp.status}")
        raw = resp.read(1024 * 256)  # cap response size defensively
    return json.loads(raw.decode("utf-8", errors="replace"))


def _resolve_once(platform: str, source_url: str) -> dict:
    resolver = _get_resolver_config(platform)
    base_url = str(resolver["base_url"]).rstrip("/")
    resolve_path = str(resolver.get("resolve_path", "/api/resolve"))
    resolve_url = f"{base_url}{resolve_path}?url={quote(source_url, safe='')}"

    data = _http_get_json(resolve_url)

    token = data.get("token")
    direct_url = data.get("url") or data.get("direct_url")

    if not token and not direct_url:
        raise ResolverError(f"Resolver for '{platform}' returned no token or direct URL.")

    file_path = str(resolver.get("file_path", "/api/file"))
    mp3_path = str(resolver.get("mp3_path", "/api/mp3"))

    medias = []
    video_url = direct_url if (direct_url and not token) else f"{base_url}{file_path}?token={token}"
    medias.append({
        "format_id": f"{platform}-video",
        "url": video_url,
        "ext": str(data.get("ext") or "mp4"),
        "quality": data.get("quality") or "Standard",
        "resolution": data.get("resolution") or "Unknown",
        "height": data.get("height"),
        "width": data.get("width"),
        "filesize": data.get("filesize"),
        "vcodec": "unknown",
        "acodec": "unknown",
        "source": "external_resolver",
    })
    if token:
        medias.append({
            "format_id": f"{platform}-audio",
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
        })

    return {
        "title": str(data.get("title") or "Video")[:300],
        "author": data.get("author"),
        "thumbnail": data.get("thumbnail"),
        "duration": data.get("duration"),
        "platform": platform.capitalize(),
        "medias": medias,
        "resolved_via": "external_resolver",
    }


def resolve_with_retry(source_url: str) -> dict:
    """Detect the platform from the URL and resolve it via the configured
    third-party resolver, retrying per remote_config's retry settings
    (mirrors Nayan's fetchTikTokWithRetry-style behavior for every
    platform, not just TikTok)."""
    platform = detect_platform(source_url)
    if not platform:
        raise ResolverError("This URL's platform is not recognized (youtube/tiktok/facebook/instagram/terabox only).")

    retry_cfg = remote_config.get_config().get("retry", {})
    max_attempts = int(retry_cfg.get("max_attempts", 2))
    backoff = float(retry_cfg.get("backoff_seconds", 1.5))

    last_exc: Exception | None = None
    for attempt in range(max_attempts):
        try:
            if attempt > 0:
                delay = min(backoff * (2 ** (attempt - 1)), 10.0)
                if delay > 0:
                    time.sleep(delay)
                logger.info("Retrying external resolver for platform=%s attempt=%d/%d", platform, attempt + 1, max_attempts)
            return _resolve_once(platform, source_url)
        except ResolverNotConfigured:
            raise  # retrying won't help; config is simply missing
        except (HTTPError, URLError, TimeoutError, ValueError, RuntimeError, OSError, ResolverError) as exc:
            last_exc = exc
            logger.warning("External resolver attempt failed for platform=%s: %s", platform, exc)
            continue

    assert last_exc is not None
    raise last_exc
