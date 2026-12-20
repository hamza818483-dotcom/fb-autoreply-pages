import gc
import hmac
import logging
import os
import re
import subprocess
import threading
import time
from urllib.parse import urlparse

from fastapi import FastAPI, Header, HTTPException, Query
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
