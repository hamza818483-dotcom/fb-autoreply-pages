"""Nayan Downloader APK-style resolver system.

This mirrors the routing observed by static analysis of
Nayan_Downloader_v1.0.7.apk (com.nayan.videodownloader):

* TikTok      -> GET  {apiBase}/tikdown?url=<encoded>     (3 attempts, 2s apart)
* YouTube     -> POST https://ytdownloader.tech/api/resolve {"url": watch-url}
                 prepared["video:<height>"] qualities, prepared["audio:140"]
                 MP3 bitrates and prepared["m4a:140"]
* TeraBox     -> GET  {vpsBase}/nayan/iterav3?url=<encoded>
* Everything else (Facebook, Instagram, X, Pinterest, Threads, Likee, ...)
              -> GET  {apiBase}/alldown?url=<encoded>     (data.low / data.high)

apiBase order matches the APK: remote-config ``api.vpsUrl`` first, then the
built-in ``https://nayan-video-downloader.vercel.app``.  ``openApiGet`` in the
APK tries each base once; that base fallback is the generic path's only retry.

Only the public URL the user pasted is sent to these third-party resolvers:
no cookies, no account credentials and no user secrets.  Resolver hosts are
outside our control and may change shape or disappear; every parser below is
therefore defensive and normalises into the same result shape the web Video
Saver already consumes::

    {title, author, thumbnail, duration, platform, images, medias[]}
    medias[] = {format_id, url, ext, quality, resolution, height, width,
                filesize, vcodec, acodec, source}
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
import urllib.request
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlparse

import remote_config

logger = logging.getLogger("video_extractor.external_resolver")

REQUEST_TIMEOUT = 30.0          # APK openGet/openApiGet timeout
YOUTUBE_TIMEOUT = 15.0          # APK youtubeYtdownTechOnce timeout
USER_AGENT = (
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0.6099.43 Mobile Safari/537.36"
)
DEFAULT_API_BASE = "https://nayan-video-downloader.vercel.app"
DEFAULT_YOUTUBE_BASE = "https://ytdownloader.tech"

YOUTUBE_QUALITIES = [
    (2160, "2160p 4K"), (1440, "1440p 2K"), (1080, "1080p Full HD"),
    (720, "720p HD"), (480, "480p"), (360, "360p"), (240, "240p"),
    (144, "144p"),
]
MP3_BITRATES = (320, 192, 128)

_HOST_PLATFORMS = [
    ("youtube", ("youtube.com", "youtu.be")),
    ("tiktok", ("tiktok.com",)),
    ("terabox", ("terabox.com", "1024terabox.com", "1024tera.com", "teraboxapp.com")),
    ("facebook", ("facebook.com", "fb.watch")),
    ("instagram", ("instagram.com",)),
    ("twitter", ("twitter.com", "x.com")),
    ("pinterest", ("pinterest.com", "pin.it")),
    ("threads", ("threads.net", "threads.com")),
    ("likee", ("likee.video", "likee.com")),
]


class ResolverError(RuntimeError):
    """Raised when the external resolver is unusable for this request."""


class ResolverNotConfigured(ResolverError):
    pass


def clean(value) -> str:
    """APK clean(): null / "null" / "undefined" become ""."""
    if value is None:
        return ""
    text = str(value).strip()
    return "" if text.lower() in ("null", "undefined") else text


def detect_platform(source_url: str) -> str | None:
    """Host-based detection (APK used substring matching; host parsing keeps
    the same routing without accepting spoofed URLs like evil.com/?tiktok.com)."""
    host = (urlparse(source_url).hostname or "").lower().rstrip(".")
    for platform, domains in _HOST_PLATFORMS:
        if any(host == d or host.endswith("." + d) for d in domains):
            return platform
    return None


def _https_base(value) -> str:
    base = clean(value).rstrip("/")
    return base if base.startswith("https://") else ""


def api_bases() -> list[str]:
    """APK apiBases(): remote vpsUrl first, then the built-in Vercel base."""
    config = remote_config.get_config()
    bases: list[str] = []
    for candidate in (
        (config.get("api") or {}).get("vpsUrl"),
        ((config.get("resolvers") or {}).get("generic") or {}).get("base_url"),
        DEFAULT_API_BASE,
    ):
        base = _https_base(candidate)
        if base and base not in bases:
            bases.append(base)
    return bases


def _resolver_entry(platform: str) -> dict:
    entry = (remote_config.get_config().get("resolvers") or {}).get(platform)
    return entry if isinstance(entry, dict) else {}


def _http_get_json(url: str, timeout: float = REQUEST_TIMEOUT) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise ResolverError(f"HTTP {resp.status}")
        raw = resp.read(1024 * 512)
    data = json.loads(raw.decode("utf-8", errors="replace"))
    if not isinstance(data, dict):
        raise ResolverError("Resolver returned a non-object response.")
    return data


def _http_post_json(url: str, body: dict, headers: dict, timeout: float) -> dict:
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        method="POST",
        headers=headers,
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise ResolverError(f"HTTP {resp.status}")
        raw = resp.read(1024 * 512)
    data = json.loads(raw.decode("utf-8", errors="replace"))
    if not isinstance(data, dict):
        raise ResolverError("Resolver returned a non-object response.")
    return data


def _get_from_bases(path_and_query: str, bases: list[str] | None = None) -> dict:
    """APK openApiGet(): try each API base once, in order."""
    last_exc: Exception | None = None
    for base in bases or api_bases():
        try:
            return _http_get_json(f"{base}{path_and_query}")
        except Exception as exc:  # HTTPError/URLError/timeout/JSON/ResolverError
            last_exc = exc
            logger.warning("Resolver base %s failed for %s: %s", base, path_and_query.split("?")[0], exc)
    raise ResolverError(f"API host unreachable ({last_exc})" if last_exc else "API host unreachable")


def _media(format_id, url, quality, ext="mp4", filesize=None, height=None, audio=False):
    return {
        "format_id": format_id,
        "url": url,
        "ext": ext,
        "quality": quality,
        "resolution": quality,
        "height": height,
        "width": None,
        "filesize": filesize,
        "vcodec": "none" if audio else "unknown",
        "acodec": ext if audio else "unknown",
        "source": "nayan_resolver",
    }


def _thumbnail(value) -> str | None:
    thumb = clean(value)
    # APK rejects Unsplash placeholders as thumbnails.
    return thumb if thumb and "unsplash.com" not in thumb else None


def _result(platform, title, medias, thumbnail=None, author=None, duration=None, images=None):
    return {
        "title": clean(title)[:300] or "Video",
        "author": clean(author) or None,
        "thumbnail": thumbnail,
        "duration": duration,
        "platform": platform.capitalize() if platform != "twitter" else "X",
        "images": images or [],
        "medias": medias,
        "resolved_via": "nayan_resolver",
    }


# ---------------------------------------------------------------------------
# Generic / Facebook / Instagram / X / Pinterest / Threads / Likee: /alldown
# ---------------------------------------------------------------------------

def resolve_generic(source_url: str, platform: str = "facebook") -> dict:
    path = clean(_resolver_entry(platform).get("resolve_path")) or "/alldown"
    data = _get_from_bases(f"{path}?url={quote(source_url, safe='')}")
    if data.get("status") is False:
        raise ResolverError(clean(data.get("error")) or "Download link not found. API also gave no link.")
    inner = data.get("data") if isinstance(data.get("data"), dict) else data
    low = clean(inner.get("low"))
    high = clean(inner.get("high"))
    single = clean(inner.get("video")) or clean(inner.get("url")) or clean(inner.get("download"))
    # APK: a single-link field fills whichever of High/Low is missing.
    high = high or single or low
    low = low or single or high
    if not high and not low:
        raise ResolverError(clean(data.get("error")) or "Download link not found. API also gave no link - try another video.")
    medias = []
    if high:
        medias.append(_media(f"{platform}-high", high, "High"))
    if low:
        medias.append(_media(f"{platform}-low", low, "Low"))
    return _result(
        platform,
        inner.get("title"),
        medias,
        thumbnail=_thumbnail(inner.get("thumbnail")),
        author=inner.get("author"),
        duration=inner.get("duration"),
    )


# ---------------------------------------------------------------------------
# TikTok: /tikdown, exactly 3 attempts 2 seconds apart (APK behaviour)
# ---------------------------------------------------------------------------

def _image_urls(value) -> list[str]:
    images: list[str] = []
    if isinstance(value, list):
        for item in value:
            if isinstance(item, dict):
                url = clean(item.get("url")) or clean(item.get("image")) or clean(item.get("src"))
            else:
                url = clean(item)
            if url:
                images.append(url)
    return images


def resolve_tiktok(source_url: str) -> dict:
    path = clean(_resolver_entry("tiktok").get("resolve_path")) or "/tikdown"
    last_exc: Exception | None = None
    for attempt in range(3):
        if attempt:
            time.sleep(2.0)
        try:
            data = _get_from_bases(f"{path}?url={quote(source_url, safe='')}")
            if data.get("status") is False:
                raise ResolverError(clean(data.get("error")) or "TikTok response not received")
            inner = data.get("data") if isinstance(data.get("data"), dict) else data
            video = clean(inner.get("video")) or clean(inner.get("url")) or clean(inner.get("download"))
            images = _image_urls(inner.get("images"))
            if not video and not images:
                raise ResolverError("TikTok response not received")
            medias = []
            if video:
                # APK puts the same data.video URL behind both Low and High.
                medias.append(_media("tiktok-high", video, "High"))
                medias.append(_media("tiktok-low", video, "Low"))
            return _result(
                "tiktok", inner.get("title"), medias,
                thumbnail=_thumbnail(inner.get("thumbnail")),
                author=inner.get("author"), images=images,
            )
        except Exception as exc:
            last_exc = exc
            logger.warning("TikTok resolve attempt %d/3 failed: %s", attempt + 1, exc)
    raise ResolverError(str(last_exc) if last_exc else "TikTok response not received")


# ---------------------------------------------------------------------------
# TeraBox: {vpsBase}/nayan/iterav3
# ---------------------------------------------------------------------------

def resolve_terabox(source_url: str) -> dict:
    path = clean(_resolver_entry("terabox").get("resolve_path")) or "/nayan/iterav3"
    data = _get_from_bases(f"{path}?url={quote(source_url, safe='')}")
    ok = data.get("success") is True or clean(data.get("status")).lower() == "ok" or bool(data.get("videos"))
    if not ok:
        raise ResolverError(clean(data.get("message")) or clean(data.get("error")) or "Terabox link not found")
    medias, images, first_title = [], [], ""
    for index, item in enumerate(data.get("videos") or []):
        if not isinstance(item, dict):
            continue
        name = clean(item.get("name")) or f"TeraBox video {index + 1}"
        first_title = first_title or name
        thumb = _thumbnail(item.get("thumbnail"))
        if thumb:
            images.append(thumb)
        download_url = clean(item.get("downloadUrl"))
        quality = clean(item.get("quality")) or "Standard"
        size = item.get("size") if isinstance(item.get("size"), (int, float)) else None
        if download_url:
            medias.append(_media(f"terabox-{index}", download_url, quality, filesize=size))
        streams = item.get("fast_stream_url")
        if isinstance(streams, dict):
            for stream_quality, stream_url in streams.items():
                url = clean(stream_url)
                if url and url != download_url:
                    medias.append(_media(
                        f"terabox-{index}-stream-{clean(stream_quality)}",
                        url, f"{name} ({clean(stream_quality)})",
                    ))
    if not medias:
        raise ResolverError("Terabox link not found")
    return _result("terabox", first_title, medias, thumbnail=images[0] if images else None, images=images)


# ---------------------------------------------------------------------------
# YouTube: POST ytdownloader.tech/api/resolve, prepared qualities + audio
# ---------------------------------------------------------------------------

_YT_ID_PATTERNS = [
    re.compile(r"[?&]v=([A-Za-z0-9_-]{11})"),
    re.compile(r"youtu\.be/([A-Za-z0-9_-]{11})"),
    re.compile(r"/shorts/([A-Za-z0-9_-]{11})"),
    re.compile(r"/embed/([A-Za-z0-9_-]{11})"),
    re.compile(r"/live/([A-Za-z0-9_-]{11})"),
]

_yt_cache: dict[str, tuple[float, dict]] = {}
_yt_cache_lock = threading.Lock()
_YT_CACHE_TTL = 600.0


def extract_youtube_id(source_url: str) -> str | None:
    for pattern in _YT_ID_PATTERNS:
        match = pattern.search(source_url)
        if match:
            return match.group(1)
    return None


def _ytdl_pick(prepared: dict, key: str, base: str) -> str:
    """APK ytdlPick(): only status=ready entries, url -> saveUrl -> token."""
    entry = prepared.get(key)
    if not isinstance(entry, dict):
        return ""
    status = clean(entry.get("status")).lower()
    if status and status != "ready":
        return ""
    for field in ("url", "saveUrl"):
        url = clean(entry.get(field))
        if url.startswith("http"):
            return url
    token = clean(entry.get("token"))
    return f"{base}/api/file?token={quote(token, safe='')}" if token else ""



def _find_prepared(data: dict) -> dict:
    """Locate the prepared selector map, top-level or nested.

    Live shape (verified 2026-12-18): prepared = {ttlMs, views: {
    "video:1080": {...}, "audio:140": {...}, "m4a:140": {...}}}.
    """
    if not isinstance(data, dict):
        return {}
    if any(k.startswith(("video:", "audio:", "m4a:")) for k in data):
        return data
    for value in data.values():
        if isinstance(value, dict):
            found = _find_prepared(value)
            if found:
                return found
    return {}

def _format_sizes(data: dict) -> dict[str, int]:
    """Map formatId -> sizeBytes from whichever list the resolver returns."""
    sizes: dict[str, int] = {}
    candidates = [data.get("formats"), data.get("format"), data.get("views"), data.get("video")]
    prepared = data.get("prepared")
    if isinstance(prepared, dict):
        candidates += [prepared.get("formats"), prepared.get("views")]
    for candidate in candidates:
        if isinstance(candidate, list):
            for item in candidate:
                if isinstance(item, dict) and clean(item.get("formatId")):
                    try:
                        sizes[clean(item["formatId"])] = int(item.get("sizeBytes") or 0) or None
                    except (TypeError, ValueError):
                        pass
    return sizes


def _resolve_youtube_once(source_url: str) -> dict:
    video_id = extract_youtube_id(source_url)
    if not video_id:
        raise ResolverError("YouTube video ID could not be read from this link.")
    with _yt_cache_lock:
        cached = _yt_cache.get(video_id)
        if cached and time.time() - cached[0] < _YT_CACHE_TTL:
            return json.loads(json.dumps(cached[1]))

    entry = _resolver_entry("youtube")
    base = _https_base(entry.get("base_url")) or DEFAULT_YOUTUBE_BASE
    resolve_path = clean(entry.get("resolve_path")) or "/api/resolve"
    headers = {
        "Content-Type": "application/json",
        "Accept": "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        "Origin": base,
        "Referer": f"{base}/download",
        "User-Agent": USER_AGENT,
        "sec-ch-ua": '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
        "sec-ch-ua-mobile": "?1",
        "sec-ch-ua-platform": '"Android"',
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
    }
    data = _http_post_json(
        f"{base}{resolve_path}",
        {"url": f"https://www.youtube.com/watch?v={video_id}"},
        headers,
        timeout=YOUTUBE_TIMEOUT,
    )
    prepared = _find_prepared(data)
    sizes = _format_sizes(data)
    medias = []
    for height, label in YOUTUBE_QUALITIES:
        url = _ytdl_pick(prepared, f"video:{height}", base)
        if url:
            size = sizes.get(f"video:{height}") or sizes.get(str(height))
            medias.append(_media(f"youtube-{height}", url, label, filesize=size, height=height))

    audio_entry = prepared.get("audio:140") if isinstance(prepared.get("audio:140"), dict) else {}
    if clean(audio_entry.get("status")).lower() == "ready" and clean(audio_entry.get("token")):
        token = quote(clean(audio_entry["token"]), safe="")
        for bitrate in MP3_BITRATES:
            medias.append(_media(
                f"youtube-mp3-{bitrate}",
                f"{base}/api/mp3?token={token}&bitrate={bitrate}",
                f"MP3 {bitrate}kbps", ext="mp3", audio=True,
            ))
    m4a_url = _ytdl_pick(prepared, "m4a:140", base)
    if m4a_url:
        medias.append(_media("youtube-m4a-128", m4a_url, "M4A 128kbps", ext="m4a", audio=True))

    if not medias:
        # Defensive fallback for a flatter response shape.
        direct = clean(data.get("url")) or clean(data.get("direct_url"))
        token = clean(data.get("token"))
        if direct:
            medias.append(_media("youtube-video", direct, "Standard"))
        elif token:
            medias.append(_media("youtube-video", f"{base}/api/file?token={quote(token, safe='')}", "Standard"))
            medias.append(_media(
                "youtube-mp3-320",
                f"{base}/api/mp3?token={quote(token, safe='')}&bitrate=320",
                "MP3 320kbps", ext="mp3", audio=True,
            ))
    if not medias:
        raise ResolverError("YouTube direct link not found")

    nested = data.get("data") if isinstance(data.get("data"), dict) else {}
    duration = data.get("durationSeconds") or data.get("duration") or nested.get("durationSeconds")
    result = _result(
        "youtube",
        data.get("title") or nested.get("title") or "YouTube Video",
        medias,
        thumbnail=_thumbnail(data.get("thumbnail")) or f"https://i.ytimg.com/vi/{video_id}/sddefault.jpg",
        author=data.get("author"),
        duration=duration if isinstance(duration, (int, float)) else None,
    )
    with _yt_cache_lock:
        _yt_cache[video_id] = (time.time(), json.loads(json.dumps(result)))
    return result


def resolve_youtube(source_url: str) -> dict:
    # APK youtubeYtdownTech retries the same resolver several times
    # (loop bounds 5/6, 1s/2s sleeps) while formats are being prepared;
    # a single attempt often sees no ready entries yet.
    attempts = 5
    last_exc: Exception | None = None
    for attempt in range(attempts):
        try:
            return _resolve_youtube_once(source_url)
        except Exception as exc:
            last_exc = exc
            logger.warning("YouTube resolve attempt %d/%d failed: %s", attempt + 1, attempts, exc)
            if attempt + 1 < attempts:
                time.sleep(1.0 if attempt == 0 else 2.0)
    raise ResolverError(str(last_exc) if last_exc else "YouTube direct link not found")


# ---------------------------------------------------------------------------
# Dispatch, in the APK's routing order
# ---------------------------------------------------------------------------

def resolve_with_retry(source_url: str) -> dict:
    platform = detect_platform(source_url)
    if platform == "tiktok":
        return resolve_tiktok(source_url)
    if platform == "youtube":
        return resolve_youtube(source_url)
    if platform == "terabox":
        return resolve_terabox(source_url)
    # Facebook/Instagram/X/Pinterest/Threads/Likee and anything else the
    # caller has already allow-listed goes through the generic /alldown path,
    # exactly like the APK's exclusion-based routing.
    return resolve_generic(source_url, platform or "generic")
