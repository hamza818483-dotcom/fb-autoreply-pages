import gc
import hmac
import logging
import os
import re
import shutil
import subprocess
import threading
from urllib.parse import urlparse

import yt_dlp
from fastapi import FastAPI, Header, HTTPException, Query
from yt_dlp.utils import DownloadError

import remote_config
import external_resolver
from retry_extract import extract_with_retry

logger = logging.getLogger("video_extractor")

class YtDlpDiagnosticLogger:
    """Keep only actionable yt-dlp diagnostics and redact request secrets."""

    _MARKERS = (
        "[debug] [youtube]", "po token", "pot ", "javascript", "js challenge",
        "player response", "innertube", "extractor args", "http error",
        "yt-dlp version", "js runtimes", "deno",
    )

    @staticmethod
    def _safe(message):
        message = str(message)
        # Do not put signed media URLs, video URLs, or request query strings in logs.
        message = re.sub(r"https?://[^\s'\"<>]+", "[redacted URL]", message)
        message = re.sub(
            r"(?i)\b(cookie|authorization|po_token|visitor_data|signature|sig|lsig|key)\s*[:=]\s*([^\s,;]+)",
            r"\1=[redacted]",
            message,
        )
        return message[:900]

    def debug(self, message):
        value = str(message)
        if any(marker in value.lower() for marker in self._MARKERS):
            logger.info("yt-dlp diagnostic: %s", self._safe(value))

    def warning(self, message):
        value = str(message)
        if any(marker in value.lower() for marker in self._MARKERS):
            logger.warning("yt-dlp diagnostic: %s", self._safe(value))

    def error(self, message):
        logger.error("yt-dlp diagnostic: %s", self._safe(message))


YTDLP_DIAGNOSTICS = YtDlpDiagnosticLogger()

app = FastAPI(title="Self-hosted Video Extractor", version="1.2.0")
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


def safe_media_url(value):
    if not isinstance(value, str) or not value.startswith("https://"):
        return None
    return value


def describe_format(fmt):
    media_url = safe_media_url(fmt.get("url"))
    if not media_url:
        return None
    ext = str(fmt.get("ext") or "mp4").lower()
    if not ext.isalnum():
        ext = "mp4"
    height = fmt.get("height")
    width = fmt.get("width")
    resolution = fmt.get("resolution")
    if not resolution and height:
        resolution = f"{height}p"
    return {
        "format_id": str(fmt.get("format_id") or ""),
        "url": media_url,
        "ext": ext,
        "quality": str(fmt.get("format_note") or resolution or "Standard"),
        "resolution": str(resolution or "Audio"),
        "height": height,
        "width": width,
        "filesize": fmt.get("filesize") or fmt.get("filesize_approx"),
        "vcodec": fmt.get("vcodec"),
        "acodec": fmt.get("acodec"),
    }


def _extract_video_info_once(source_url: str, extra_extractor_args: dict | None = None):
    # yt-dlp automatically uses Deno when installed. yt-dlp[default] supplies
    # the matching yt-dlp-ejs challenge solver package required by YouTube.
    options = {
        "quiet": True,
        "no_warnings": True,
        # Verbose mode is routed through a redacting, allow-listed logger so
        # YouTube client/PO-token/JS-challenge diagnostics reach Render logs
        # without exposing signed media URLs, cookies, or request tokens.
        "verbose": True,
        "logger": YTDLP_DIAGNOSTICS,
        "noplaylist": True,
        "skip_download": True,
        "cachedir": False,
        "socket_timeout": 25,
        "retries": 2,
        "extractor_retries": 2,
        "fragment_retries": 2,
        "ignoreerrors": False,
    }
    if extra_extractor_args:
        options["extractor_args"] = extra_extractor_args
    logger.info(
        "Starting extraction: yt-dlp=%s, extractor_args=%s",
        yt_dlp.version.__version__, bool(extra_extractor_args),
    )
    with yt_dlp.YoutubeDL(options) as ydl:
        info = ydl.extract_info(source_url, download=False)

    if not info:
        raise DownloadError("No video information was returned.")
    if isinstance(info, dict) and info.get("_type") == "playlist":
        raise HTTPException(status_code=400, detail="Playlists are not supported. Use a single video link.")

    if not remote_config.is_platform_enabled(info.get("extractor_key") or info.get("extractor")):
        raise HTTPException(
            status_code=503,
            detail="This platform is temporarily disabled by the service configuration. Please try again later.",
        )

    formats = info.get("formats") or []
    progressive = []
    video_only = []
    audio_only = []
    seen = set()

    for fmt in formats:
        protocol = str(fmt.get("protocol") or "").lower()
        if protocol not in ("http", "https"):
            continue
        video_codec = fmt.get("vcodec")
        audio_codec = fmt.get("acodec")
        item = describe_format(fmt)
        if not item or not item["format_id"] or item["format_id"] in seen:
            continue

        if video_codec and video_codec != "none" and audio_codec and audio_codec != "none":
            progressive.append(item)
            seen.add(item["format_id"])
        elif video_codec and video_codec != "none":
            video_only.append(item)
            seen.add(item["format_id"])
        elif (not video_codec or video_codec == "none") and audio_codec and audio_codec != "none":
            audio_only.append(item)
            seen.add(item["format_id"])

    progressive.sort(key=lambda item: (item.get("height") or 0, item.get("filesize") or 0), reverse=True)
    video_only.sort(key=lambda item: (item.get("height") or 0, item.get("filesize") or 0), reverse=True)
    audio_only.sort(key=lambda item: item.get("filesize") or 0, reverse=True)

    if not progressive and not video_only and not audio_only:
        raise HTTPException(
            status_code=422,
            detail="The platform returned no directly downloadable video/audio formats for this link.",
        )

    return {
        "title": str(info.get("title") or "Video")[:300],
        "author": info.get("uploader") or info.get("channel"),
        "thumbnail": info.get("thumbnail"),
        "duration": info.get("duration"),
        "platform": info.get("extractor_key") or info.get("extractor"),
        "medias": progressive + video_only + audio_only,
    }


def extract_video_info(source_url: str):
    """Public entry point — Nayan-style architecture: this service does not
    scrape/extract video data itself. It detects the platform from the URL
    and calls the matching third-party resolver configured in remote_config
    ("resolvers.<platform>.base_url"), with retry. If no resolver is
    configured for that platform, this raises a clear, actionable error
    rather than silently failing."""
    try:
        return external_resolver.resolve_with_retry(source_url)
    except external_resolver.ResolverNotConfigured as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except external_resolver.ResolverError as exc:
        raise HTTPException(status_code=502, detail=f"The external resolver could not process this link: {exc}")


@app.api_route("/", methods=["GET", "HEAD"])
def root():
    return {"ok": True, "service": "video-extractor", "health": "/health"}


@app.get("/health")
def health():
    return {
        "ok": True,
        "service": "video-extractor",
        "release": "2026-11-26-fix3",
        "yt_dlp_version": yt_dlp.version.__version__,
        "javascript_runtime": "deno" if shutil.which("deno") else None,
        "youtube_js_challenge_support": bool(shutil.which("deno")),
        "ffmpeg_available": bool(shutil.which("ffmpeg")),
        "download_jobs_enabled": True,
        "temporary_storage": "ephemeral",
        "job_ttl_seconds": JOB_TTL_SECONDS,
        "max_job_bytes": JOB_MAX_BYTES,
        "job_queue_limit": JOB_QUEUE_LIMIT,
        "youtube_player_client": "yt-dlp default (not forced)",
        "youtube_diagnostics": "redacted verbose diagnostics enabled",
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
        except DownloadError as exc:
            raw = str(exc)
            message = raw.lower()
            # Keep the actionable extractor reason, but never return full URLs/tokens.
            safe_reason = re.sub(r"https?://\S+", "[source URL]", raw)
            safe_reason = re.sub(
                r"(?i)\b(cookie|authorization|po_token|visitor_data|signature|sig|lsig|key)\s*[:=]\s*([^\s,;]+)",
                r"\1=[redacted]",
                safe_reason,
            )
            safe_reason = safe_reason.strip()[-700:] or "yt-dlp returned an empty extraction error."
            if "429" in message or "too many requests" in message:
                code, status, hint = "SOURCE_RATE_LIMITED", 429, "The source platform is rate-limiting requests from this server. Wait before retrying and avoid repeated rapid fetches."
            elif "failed to extract any player response" in message:
                code, status, hint = "YOUTUBE_PLAYER_RESPONSE_MISSING", 422, "YouTube did not return a usable player response to yt-dlp. The logs also show HTTP 403 responses; this usually indicates a platform-side player/access challenge and does not prove that the video is private. Avoid rapid retries and test again later."
            elif any(term in message for term in ("private", "login", "sign in", "authentication", "cookies")):
                code, status, hint = "VIDEO_REQUIRES_LOGIN", 403, "Try a public video link that does not require an account."
            elif "403" in message or "forbidden" in message:
                code, status, hint = "SOURCE_ACCESS_DENIED", 502, "The source platform refused the extractor request from this server. This may be an IP-based restriction or a platform-side challenge; it does not by itself mean the video is private. Avoid repeated retries and try again later."
            elif any(term in message for term in ("javascript", "js runtime", "challenge", "player response", "po token")):
                code, status, hint = "PLATFORM_CHALLENGE_FAILED", 422, "The platform's anti-bot/player verification blocked extraction. Retry later or try another public video."
            elif any(term in message for term in ("not available", "unavailable", "removed", "private video")):
                code, status, hint = "VIDEO_UNAVAILABLE", 422, "Check that the video is still public and the link is correct."
            elif any(term in message for term in ("unsupported url", "no suitable extractor")):
                code, status, hint = "UNSUPPORTED_SOURCE", 400, "This URL format is not supported by the current extractor."
            elif any(term in message for term in ("timed out", "timeout", "connection", "network", "http error 5")):
                code, status, hint = "SOURCE_NETWORK_ERROR", 502, "The source platform did not respond reliably. Retry in a moment."
            else:
                code, status, hint = "EXTRACTION_FAILED", 422, "The extractor failed; use the diagnostic reason below to identify the platform-side issue."
            logger.error("Extraction failed [%s]: %s", code, safe_reason)
            raise HTTPException(status_code=status, detail={
                "message": "Video extraction failed.",
                "code": code,
                "stage": "yt-dlp extraction",
                "cause": safe_reason,
                "hint": hint,
            })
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


# NOTE: As of the Nayan-style external-resolver architecture above,
# /extract no longer uses yt-dlp at all — it calls the configured
# third-party resolver and returns its direct/token URLs straight to the
# client. This /jobs subsystem (server-side yt-dlp download + FFmpeg
# re-encode) is now independent of /extract and is kept only for any
# existing integration that still calls it directly with a format_id from
# the old yt-dlp-based /extract response shape. New clients should
# download directly from the "medias[].url" returned by /extract instead
# of creating a job.
#
# Temporary download jobs adapted from the workflow in wpacademy/ytdl-wp-lite.
# Jobs live only in this Render instance's ephemeral filesystem and memory.
import secrets
import time
import uuid
from pathlib import Path
from fastapi import Body
from fastapi.responses import FileResponse

JOB_DIR = Path(os.environ.get("VIDEO_JOB_DIR", "/tmp/video-downloader-jobs"))
JOB_TTL_SECONDS = int(os.environ.get("VIDEO_JOB_TTL_SECONDS", "3600"))
JOB_MAX_BYTES = int(os.environ.get("VIDEO_JOB_MAX_BYTES", str(500 * 1024 * 1024)))
JOB_QUEUE_LIMIT = max(1, int(os.environ.get("VIDEO_JOB_QUEUE_LIMIT", "5")))
JOB_LOCK = threading.RLock()
DOWNLOAD_SEMAPHORE = threading.BoundedSemaphore(1)
DOWNLOAD_JOBS = {}

def _remove_job(job_id: str):
    with JOB_LOCK:
        job = DOWNLOAD_JOBS.pop(job_id, None)
    if job:
        try:
            Path(job.get("path", "")).unlink(missing_ok=True)
        except (OSError, ValueError):
            pass

def _cleanup_expired_jobs():
    now = time.time()
    with JOB_LOCK:
        expired = [key for key, value in DOWNLOAD_JOBS.items()
                   if now - value.get("created_at", now) > JOB_TTL_SECONDS]
    for key in expired:
        _remove_job(key)
    # Also clean orphaned files left behind by a Render restart.
    if JOB_DIR.exists():
        for old_file in JOB_DIR.iterdir():
            try:
                if old_file.is_file() and now - old_file.stat().st_mtime > JOB_TTL_SECONDS:
                    old_file.unlink(missing_ok=True)
            except OSError:
                pass

def _cleanup_worker():
    while True:
        time.sleep(300)
        _cleanup_expired_jobs()

threading.Thread(target=_cleanup_worker, name="video-job-cleanup", daemon=True).start()

def _queued_job_worker(job_id: str, token: str, source_url: str, format_id: str, output_format: str):
    # Render Free runs one media conversion at a time; keep additional student
    # requests queued instead of rejecting every request while busy.
    with DOWNLOAD_SEMAPHORE:
        with JOB_LOCK:
            if job_id not in DOWNLOAD_JOBS:
                return
        _job_worker(job_id, token, source_url, format_id, output_format)


def _job_worker(job_id: str, token: str, source_url: str, format_id: str, output_format: str):
    with JOB_LOCK:
        if job_id in DOWNLOAD_JOBS:
            DOWNLOAD_JOBS[job_id]["status"] = "processing"
            DOWNLOAD_JOBS[job_id]["message"] = "Inspecting video formats…"
    output_template = str(JOB_DIR / f"{job_id}.%(ext)s")
    try:
        JOB_DIR.mkdir(parents=True, exist_ok=True)
        _cleanup_expired_jobs()
        with yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True, "noplaylist": True,
                               "cachedir": False, "socket_timeout": 30, "retries": 2,
                               "fragment_retries": 2, "skip_download": True}) as ydl:
            info = ydl.extract_info(source_url, download=False)
        selected = next((f for f in (info.get("formats") or [])
                         if str(f.get("format_id") or "") == format_id), None)
        if not selected:
            raise RuntimeError("The selected format is no longer available. Fetch the link again.")
        vcodec, acodec = selected.get("vcodec"), selected.get("acodec")
        is_video = bool(vcodec and vcodec != "none")
        is_audio = bool(acodec and acodec != "none")
        audio_formats = {"mp3", "m4a", "wav", "flac"}
        video_formats = {"mp4", "webm", "mkv"}
        if output_format not in audio_formats | video_formats:
            raise RuntimeError("This output format is not supported.")
        if output_format in audio_formats:
            if not is_audio:
                raise RuntimeError("Select an audio format to create an audio file.")
            selector = format_id
        else:
            if not is_video:
                raise RuntimeError("Select a video format to create a video file.")
            selector = f"{format_id}+bestaudio/best" if not is_audio else format_id
        def progress_hook(data):
            with JOB_LOCK:
                job = DOWNLOAD_JOBS.get(job_id)
                if not job:
                    return
                if data.get("status") == "downloading":
                    total = data.get("total_bytes") or data.get("total_bytes_estimate") or 0
                    done = data.get("downloaded_bytes") or 0
                    job["progress"] = min(99, int(done * 100 / total)) if total else job.get("progress", 0)
                    job["downloaded_bytes"] = done
                    job["total_bytes"] = total or None
                    job["message"] = "Downloading video…"
                elif data.get("status") == "finished":
                    job["progress"] = 96
                    job["message"] = "Preparing output file…"
        opts = {"format": selector, "outtmpl": output_template, "noplaylist": True,
                "quiet": True, "no_warnings": True, "cachedir": False,
                "socket_timeout": 30, "retries": 2, "fragment_retries": 2,
                "progress_hooks": [progress_hook], "max_filesize": JOB_MAX_BYTES}
        if not shutil.which("ffmpeg"):
            raise RuntimeError("FFmpeg is not installed on the download server yet.")
        if output_format in audio_formats:
            opts["postprocessors"] = [{
                "key": "FFmpegExtractAudio",
                "preferredcodec": output_format,
                "preferredquality": "0",
            }]
        else:
            # Merge separate video/audio streams into a broadly compatible
            # intermediate container, then create the requested final format.
            opts["merge_output_format"] = "mkv"
        with yt_dlp.YoutubeDL(opts) as ydl:
            ydl.download([source_url])
        candidates = [p for p in JOB_DIR.glob(f"{job_id}.*")
                      if p.is_file() and p.suffix.lower() not in (".part", ".ytdl", ".temp")]
        if not candidates:
            raise RuntimeError("The processed download file was not created.")

        matching = [p for p in candidates if p.suffix.lower() == f".{output_format}"]
        if output_format in audio_formats:
            if not matching:
                raise RuntimeError(f"The server could not create the requested {output_format.upper()} audio file.")
            final_path = max(matching, key=lambda p: p.stat().st_size)
        else:
            source_path = max(candidates, key=lambda p: p.stat().st_size)
            final_path = source_path
            if source_path.suffix.lower() != f".{output_format}":
                target_path = JOB_DIR / f"{job_id}.{output_format}"
                if output_format == "mp4":
                    codec_args = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                                  "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"]
                elif output_format == "webm":
                    codec_args = ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "5",
                                  "-crf", "32", "-b:v", "0", "-c:a", "libopus", "-b:a", "96k"]
                else:
                    codec_args = ["-c", "copy"]
                subprocess.run(
                    ["ffmpeg", "-y", "-i", str(source_path), *codec_args, str(target_path)],
                    check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                    text=True, timeout=1800,
                )
                if not target_path.is_file():
                    raise RuntimeError("FFmpeg did not create the requested output file.")
                source_path.unlink(missing_ok=True)
                final_path = target_path
        size = final_path.stat().st_size
        if size <= 0 or size > JOB_MAX_BYTES:
            raise RuntimeError("The resulting file is empty or exceeds the configured file-size limit.")
        if final_path.suffix.lower() != f".{output_format}":
            raise RuntimeError(f"The server could not create the requested {output_format.upper()} file. Please choose another format.")
        with JOB_LOCK:
            job = DOWNLOAD_JOBS.get(job_id)
            if job:
                job.update(status="complete", progress=100, message="Download ready",
                           path=str(final_path), filename=f"video.{output_format}",
                           size=size, output_format=output_format)
    except Exception as exc:
        safe_error = re.sub(r"https?://\S+", "[redacted URL]", str(exc))[:500]
        logger.error("Download job %s failed: %s", job_id, safe_error)
        with JOB_LOCK:
            job = DOWNLOAD_JOBS.get(job_id)
            if job:
                job.update(status="failed", message=safe_error, progress=0)
        for p in JOB_DIR.glob(f"{job_id}.*"):
            try: p.unlink(missing_ok=True)
            except OSError: pass

@app.post("/jobs")
def create_download_job(payload: dict = Body(...), x_api_key: str | None = Header(default=None)):
    if not API_KEY or not x_api_key or not hmac.compare_digest(x_api_key, API_KEY):
        raise HTTPException(status_code=401, detail="Invalid API key.")
    source = validate_source(str(payload.get("url") or ""))
    host = (urlparse(source).hostname or "").lower()
    if host == "youtube.com" or host.endswith(".youtube.com") or host in ("youtu.be", "youtube-nocookie.com"):
        raise HTTPException(status_code=403, detail="YouTube file extraction is not enabled. Use YouTube Studio or Google Takeout for your own videos.")
    format_id = str(payload.get("format_id") or "")
    output_format = str(payload.get("output_format") or "mp4").lower()
    if not re.fullmatch(r"[A-Za-z0-9._+-]{1,80}", format_id):
        raise HTTPException(status_code=400, detail="A valid format_id is required.")
    if output_format not in {"mp4", "webm", "mkv", "mp3", "m4a", "wav", "flac"}:
        raise HTTPException(status_code=400, detail="The requested output format is not allowed.")
    _cleanup_expired_jobs()
    with JOB_LOCK:
        if sum(1 for item in DOWNLOAD_JOBS.values() if item.get("status") in ("queued", "processing")) >= JOB_QUEUE_LIMIT:
            raise HTTPException(status_code=429, detail="The download queue is full. Please wait a little and try again.")
        job_id = uuid.uuid4().hex
        token = secrets.token_urlsafe(32)
        DOWNLOAD_JOBS[job_id] = {"token": token, "status": "queued", "progress": 0,
            "message": "Queued", "created_at": time.time(), "path": None}
    thread = threading.Thread(target=_queued_job_worker, args=(job_id, token, source, format_id, output_format), daemon=True)
    thread.start()
    return {"job_id": job_id, "token": token, "status": "queued"}

def _get_valid_job(job_id: str, token: str):
    with JOB_LOCK:
        job = DOWNLOAD_JOBS.get(job_id)
        if not job or not secrets.compare_digest(str(job.get("token", "")), token):
            raise HTTPException(status_code=404, detail="Download job not found or expired.")
        expired = time.time() - job.get("created_at", time.time()) > JOB_TTL_SECONDS
    if expired:
        _remove_job(job_id)
        raise HTTPException(status_code=404, detail="Download job not found or expired.")
    return job


@app.get("/jobs/{job_id}")
def get_download_job(job_id: str, token: str = Query(...), x_api_key: str | None = Header(default=None)):
    if not API_KEY or not x_api_key or not hmac.compare_digest(x_api_key, API_KEY):
        raise HTTPException(status_code=401, detail="Invalid API key.")
    job = _get_valid_job(job_id, token)
    with JOB_LOCK:
        return {key: job.get(key) for key in ("status", "progress", "message", "filename", "size", "downloaded_bytes", "total_bytes")}

@app.get("/jobs/{job_id}/file")
def get_download_job_file(job_id: str, token: str = Query(...), x_api_key: str | None = Header(default=None)):
    if not API_KEY or not x_api_key or not hmac.compare_digest(x_api_key, API_KEY):
        raise HTTPException(status_code=401, detail="Invalid API key.")
    job = _get_valid_job(job_id, token)
    with JOB_LOCK:
        if job.get("status") != "complete" or not job.get("path"):
            raise HTTPException(status_code=409, detail="The download is not ready yet.")
        path = Path(job["path"])
        filename = job.get("filename") or "video.mp4"
    if not path.is_file():
        _remove_job(job_id)
        raise HTTPException(status_code=404, detail="The temporary file has expired.")
    mime = {".mp4": "video/mp4", ".webm": "video/webm", ".mkv": "video/x-matroska", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".flac": "audio/flac"}.get(path.suffix.lower(), "application/octet-stream")
    return FileResponse(path, filename=filename, media_type=mime)
