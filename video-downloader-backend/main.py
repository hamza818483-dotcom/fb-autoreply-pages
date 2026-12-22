import gc
import hmac
import logging
import os
import re
import subprocess
import threading
import time
from urllib.parse import urlparse

from fastapi import Body, FastAPI, Header, HTTPException, Query
from fastapi.responses import StreamingResponse

import remote_config
import external_resolver
import facebook_scraper

logger = logging.getLogger("video_extractor")

app = FastAPI(title="Self-hosted Video Extractor", version="2.0.0")
API_KEY = os.environ.get("API_KEY", "")
# Prefetch + Fetch + media proxy can extract at once; a single
# non-blocking slot turned that into 429 'quota' errors for the user.
# Extraction is just waiting on the resolver over HTTP, no heavy CPU/RAM
# work on Render, so concurrency can be high. The old limit of 1 was the
# bug. 20 is only a sanity cap against runaway abuse.
EXTRACTION_LOCK = threading.BoundedSemaphore(20)

# Extract cache + single-flight: the same link is resolved by paste
# prefetch, Fetch, preview and download proxy within minutes. Without a
# cache each one re-ran the slow resolver (15-50s for Facebook) and
# queued behind the others. Now one extraction serves them all.
_EXTRACT_CACHE: dict[str, tuple[float, dict]] = {}
_EXTRACT_INFLIGHT: dict[str, threading.Event] = {}
_EXTRACT_CACHE_LOCK = threading.Lock()
_EXTRACT_CACHE_TTL = 600.0


def extract_cached(source_url: str):
    while True:
        with _EXTRACT_CACHE_LOCK:
            hit = _EXTRACT_CACHE.get(source_url)
            if hit and time.time() - hit[0] < _EXTRACT_CACHE_TTL:
                return hit[1]
            event = _EXTRACT_INFLIGHT.get(source_url)
            if event is None:
                event = threading.Event()
                _EXTRACT_INFLIGHT[source_url] = event
                break
        event.wait(timeout=120)
    try:
        if not EXTRACTION_LOCK.acquire(timeout=90):
            raise HTTPException(status_code=429, detail="The extractor is busy. Please retry shortly.")
        try:
            result = extract_video_info(source_url)
        finally:
            EXTRACTION_LOCK.release()
        with _EXTRACT_CACHE_LOCK:
            if len(_EXTRACT_CACHE) > 64:
                _EXTRACT_CACHE.clear()
            _EXTRACT_CACHE[source_url] = (time.time(), result)
        return result
    finally:
        with _EXTRACT_CACHE_LOCK:
            _EXTRACT_INFLIGHT.pop(source_url, None)
        event.set()


@app.on_event("startup")
def _start_remote_config_refresh():
    # No-op if REMOTE_CONFIG_URL is unset; otherwise fetches once immediately
    # and then refreshes on an interval in a background thread.
    remote_config.start_background_refresh()


ALLOWED_DOMAINS = {
    "youtube.com", "youtu.be",
    "facebook.com", "fb.watch",
    "instagram.com",
    "tiktok.com",
    "twitter.com", "x.com",
    "pinterest.com", "pin.it",
    "terabox.com", "1024terabox.com", "1024tera.com", "teraboxapp.com",
    "threads.net", "threads.com",
    "likee.video", "likee.com",
}


def validate_source(raw_url: str) -> str:
    if len(raw_url) > 4096:
        raise HTTPException(status_code=400, detail="URL is too long.")
    try:
        parsed = urlparse(raw_url)
        host = (parsed.hostname or "").lower().rstrip(".")
        port = parsed.port
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid URL.")

    if parsed.scheme not in ("http", "https") or not host:
        raise HTTPException(status_code=400, detail="Only HTTP(S) video links are supported.")
    if parsed.username or parsed.password or port not in (None, 80, 443):
        raise HTTPException(status_code=400, detail="This URL is not supported.")
    extra_domains = set(remote_config.get_config().get("extra_allowed_domains", []))
    allowed = ALLOWED_DOMAINS | extra_domains
    if not any(host == domain or host.endswith("." + domain) for domain in allowed):
        raise HTTPException(status_code=400, detail="This platform is not supported.")
    return raw_url


def extract_video_info(source_url: str):
    """APK-exact routing (see external_resolver.py):

    TikTok /tikdown, YouTube POST resolve, TeraBox /nayan/iterav3, and
    Facebook/Instagram/everything else through the generic /alldown
    High/Low resolver.  Facebook additionally falls back to our own
    public-page scraper (facebook_scraper.py) when the APK-style resolver
    gives no link, so a resolver outage does not break FB downloads.
    """
    platform = external_resolver.detect_platform(source_url)
    try:
        return external_resolver.resolve_with_retry(source_url)
    except external_resolver.ResolverNotConfigured as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except external_resolver.ResolverError as exc:
        if platform == "facebook":
            try:
                return facebook_scraper.resolve_facebook_video(source_url)
            except facebook_scraper.FacebookScrapeError as scrape_exc:
                raise HTTPException(
                    status_code=502,
                    detail=f"Facebook resolver and scraper both failed: {exc} / {scrape_exc}",
                )
        raise HTTPException(status_code=502, detail=f"The external resolver could not process this link: {exc}")


@app.api_route("/", methods=["GET", "HEAD"])
def root():
    return {"ok": True, "service": "video-extractor", "health": "/health"}


@app.get("/health")
def health():
    return {
        "ok": True,
        "service": "video-extractor",
        "release": "2026-12-18-nayan-apk-system",
        "extraction_method": "nayan_apk_resolver",
        "remote_config": remote_config.get_status(),
    }


@app.get("/extract")
def extract(
    url: str = Query(..., min_length=8, max_length=4096),
    x_api_key: str | None = Header(default=None),
):
    if not API_KEY:
        raise HTTPException(status_code=503, detail="Backend API key is not configured.")
    if not x_api_key or not hmac.compare_digest(x_api_key, API_KEY):
        raise HTTPException(status_code=401, detail="Invalid API key.")

    maintenance = remote_config.get_config().get("maintenance", {})
    if maintenance.get("active"):
        raise HTTPException(
            status_code=503,
            detail=maintenance.get("message") or "The service is temporarily under maintenance. Please try again later.",
        )

    source_url = validate_source(url)
    try:
        try:
            return extract_cached(source_url)
        except HTTPException:
            raise
        except Exception as exc:
            logger.exception("Unexpected extraction failure")
            cause = re.sub(r"https?://\S+", "[source URL]", str(exc))[-500:] or type(exc).__name__
            raise HTTPException(status_code=502, detail={
                "message": "The video platform could not be reached.",
                "code": "BACKEND_UNEXPECTED_ERROR",
                "stage": "backend extraction",
                "cause": f"{type(exc).__name__}: {cause}",
                "hint": "Check Render application logs using the timestamp of this request.",
            })
    finally:
        gc.collect()


@app.get("/clip")
def clip(
    url: str = Query(..., min_length=8, max_length=4096),
    start: float = Query(0, ge=0, le=86400),
    end: float = Query(..., gt=0, le=86400),
    format_id: str = Query("", max_length=80),
    x_api_key: str | None = Header(default=None),
):
    """Instant clip: resolve like the APK system, then ffmpeg stream-copy
    only the selected span and stream it back. No re-encode, so the cut
    starts arriving almost immediately (keyframe-accurate within ~1s)."""
    if not API_KEY:
        raise HTTPException(status_code=503, detail="Backend API key is not configured.")
    if not x_api_key or not hmac.compare_digest(x_api_key, API_KEY):
        raise HTTPException(status_code=401, detail="Invalid API key.")
    if end <= start or end - start > 3600:
        raise HTTPException(status_code=400, detail="Clip span must be between 0 and 3600 seconds.")
    source_url = validate_source(url)
    info = extract_cached(source_url)
    medias = [m for m in info.get("medias", []) if m.get("url")]
    selected = None
    if format_id:
        selected = next((m for m in medias if m.get("format_id") == format_id), None)
    if selected is None:
        selected = next((m for m in medias if m.get("vcodec") not in (None, "none")), medias[0] if medias else None)
    if not selected:
        raise HTTPException(status_code=404, detail="No downloadable format found for this link.")
    try:
        import imageio_ffmpeg
        ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        raise HTTPException(status_code=503, detail="Clip engine is not available on the server.")
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "error",
        "-ss", f"{start:.3f}", "-to", f"{end:.3f}",
        "-i", selected["url"],
        "-c", "copy", "-movflags", "frag_keyframe+empty_moov+default_base_moof",
        "-f", "mp4", "pipe:1",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

    def stream():
        try:
            while True:
                chunk = proc.stdout.read(65536)
                if not chunk:
                    break
                yield chunk
        finally:
            proc.kill()

    return StreamingResponse(stream(), media_type="video/mp4", headers={
        "Content-Disposition": 'attachment; filename="clip.mp4"',
        "Cache-Control": "no-store",
    })


# --- Seal Mode (yt-dlp engine, same engine the Seal Android app uses) ---
# Own implementation with the yt-dlp library; no Seal app code copied.
import ipaddress as _ipaddress
from concurrent.futures import ThreadPoolExecutor as _TPE, TimeoutError as _FutTimeout

_SEAL_EXECUTOR = _TPE(max_workers=4, thread_name_prefix="seal")
_SEAL_CACHE: dict[str, tuple[float, dict]] = {}
_SEAL_CACHE_LOCK = threading.Lock()


def _validate_seal_source(raw_url: str) -> str:
    if len(raw_url) > 4096:
        raise HTTPException(status_code=400, detail="URL is too long.")
    try:
        parsed = urlparse(raw_url)
        host = (parsed.hostname or "").lower().rstrip(".")
        port = parsed.port
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid URL.")
    if parsed.scheme not in ("http", "https") or not host:
        raise HTTPException(status_code=400, detail="Only HTTP(S) video links are supported.")
    if parsed.username or parsed.password or port not in (None, 80, 443):
        raise HTTPException(status_code=400, detail="This URL is not supported.")
    if host in ("localhost",) or host.endswith((".local", ".internal", ".lan")):
        raise HTTPException(status_code=400, detail="This URL is not supported.")
    try:
        ip = _ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise HTTPException(status_code=400, detail="This URL is not supported.")
    except ValueError:
        pass
    return raw_url


def _seal_resolve_sync(source_url: str) -> dict:
    import yt_dlp
    opts = {
        "quiet": True, "no_warnings": True, "noplaylist": True,
        "skip_download": True, "socket_timeout": 20, "retries": 1,
        "extractor_retries": 1, "http_headers": {
            "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36",
        },
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(source_url, download=False)
    if not info:
        raise ValueError("No video info found for this link.")
    if info.get("_type") == "playlist" or info.get("entries"):
        entries = [e for e in (info.get("entries") or []) if e]
        if not entries:
            raise ValueError("Playlist is empty or private.")
        info = entries[0]
    raw_formats = info.get("formats") or []
    if not raw_formats and info.get("url"):
        raw_formats = [info]
    progressive, audio_only = [], []
    for f in raw_formats:
        url = f.get("url") or ""
        if url.startswith("http://"):
            url = "https://" + url[len("http://"):]
        if not url.startswith("https://"):
            continue
        if f.get("protocol") in ("m3u8", "m3u8_native", "http_dash_segments"):
            continue
        vcodec = f.get("vcodec")
        acodec = f.get("acodec")
        ext0 = (f.get("ext") or "").lower()
        if vcodec is None and acodec is None:
            # Generic/direct-file formats: codec unknown, assume playable.
            has_video = ext0 not in ("m4a", "mp3", "opus", "ogg", "wav", "aac")
            has_audio = True
            vcodec = "unknown" if has_video else "none"
            acodec = "unknown"
        else:
            vcodec = vcodec or "none"
            acodec = acodec or "none"
            has_video = vcodec != "none"
            has_audio = acodec != "none"
        if not has_video and not has_audio:
            continue
        height = f.get("height") or 0
        ext = (f.get("ext") or "mp4").lower()
        abr = f.get("abr") or f.get("tbr") or 0
        if has_video and has_audio:
            label = f"{height}p" if height else (f.get("format_note") or "Video")
            quality = label
        elif has_audio:
            label = f"Audio {int(abr)}kbps" if abr else "Audio"
            quality = label
        else:
            continue  # video-only needs merge; Seal app merges with FFmpeg, web proxy cannot
        fid = str(f.get("format_id") or "")
        if not re.fullmatch(r"[A-Za-z0-9._+-]{1,80}", fid):
            fid = f"seal{len(progressive)+len(audio_only)}"
        item = {
            "label": label, "quality": quality, "ext": ext, "url": url,
            "has_audio": has_audio, "has_video": has_video,
            "filesize": f.get("filesize") or f.get("filesize_approx"),
            "height": height or None, "format_id": fid,
            "vcodec": vcodec, "acodec": acodec, "_abr": abr,
            "_tbr": f.get("tbr") or 0,
        }
        (progressive if has_video else audio_only).append(item)
    progressive.sort(key=lambda x: (x["height"] or 0, x["_tbr"]), reverse=True)
    seen, videos = set(), []
    for item in progressive:
        key = (item["height"], item["ext"])
        if key in seen:
            continue
        seen.add(key)
        videos.append(item)
    audio_only.sort(key=lambda x: x["_abr"], reverse=True)
    formats = (videos[:10] + audio_only[:2])[:12]
    if not formats:
        raise ValueError("No direct downloadable format found (video may be private, live, or DRM/HLS-only).")
    for item in formats:
        item.pop("_abr", None); item.pop("_tbr", None)
    return {
        "status": True,
        "title": info.get("title") or "Video Found",
        "thumbnail": info.get("thumbnail"),
        "duration": info.get("duration"),
        "author": info.get("uploader") or info.get("channel"),
        "platform": info.get("extractor_key") or info.get("extractor"),
        "resolved_via": "seal_yt_dlp",
        "formats": formats,
        "medias": formats,
    }


@app.post("/seal/resolve")
def seal_resolve(payload: dict = Body(...), x_api_key: str | None = Header(default=None)):
    if not API_KEY:
        raise HTTPException(status_code=503, detail="Backend API key is not configured.")
    if not x_api_key or not hmac.compare_digest(x_api_key, API_KEY):
        raise HTTPException(status_code=401, detail="Invalid API key.")
    raw_url = payload.get("url") if isinstance(payload, dict) else None
    if not isinstance(raw_url, str) or len(raw_url) < 8:
        raise HTTPException(status_code=400, detail="Please provide a valid video URL.")
    source_url = _validate_seal_source(raw_url.strip())
    with _SEAL_CACHE_LOCK:
        hit = _SEAL_CACHE.get(source_url)
        if hit and time.time() - hit[0] < 600:
            return hit[1]
    try:
        result = _SEAL_EXECUTOR.submit(_seal_resolve_sync, source_url).result(timeout=90)
    except _FutTimeout:
        raise HTTPException(status_code=504, detail="Seal Mode resolve timed out. Please retry.")
    except HTTPException:
        raise
    except Exception as exc:
        msg = re.sub(r"https?://\S+", "[source URL]", str(exc))[-400:] or type(exc).__name__
        raise HTTPException(status_code=502, detail=f"Seal Mode could not resolve this link: {msg}")
    with _SEAL_CACHE_LOCK:
        if len(_SEAL_CACHE) > 64:
            _SEAL_CACHE.clear()
        _SEAL_CACHE[source_url] = (time.time(), result)
    return result
