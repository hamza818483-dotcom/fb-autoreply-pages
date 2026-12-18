import gc
import hmac
import logging
import os
import re
import threading
from urllib.parse import urlparse

from fastapi import FastAPI, Header, HTTPException, Query

import remote_config
import external_resolver
import facebook_scraper

logger = logging.getLogger("video_extractor")

app = FastAPI(title="Self-hosted Video Extractor", version="2.0.0")
API_KEY = os.environ.get("API_KEY", "")
EXTRACTION_LOCK = threading.BoundedSemaphore(1)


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
    if not EXTRACTION_LOCK.acquire(blocking=False):
        raise HTTPException(status_code=429, detail="The extractor is busy. Please retry shortly.")

    try:
        try:
            return extract_video_info(source_url)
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
        EXTRACTION_LOCK.release()
