"""Remote config loader for the video-downloader backend.

Fetches a small JSON config from a GitHub raw URL so operational knobs
(maintenance mode, retry tuning, per-platform enable flags, an optional
extra allowed-domain list) can change without a redeploy.

Design goals:
- Never let a remote-config fetch failure break the service. If the
  remote file is unreachable or malformed, we fall back to the last
  known-good config (or safe built-in defaults on first boot).
- Never let remote config *add* capability that bypasses this service's
  own safety rules (e.g. it cannot re-enable YouTube file extraction,
  and it cannot expand ALLOWED_DOMAINS beyond an explicit opt-in list
  that still goes through the same validate_source() checks).
- Cache + background refresh so normal requests never block on network
  I/O to GitHub.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
import urllib.request
from urllib.error import URLError, HTTPError

logger = logging.getLogger("video_extractor.remote_config")

CONFIG_URL = os.environ.get(
    "REMOTE_CONFIG_URL",
    "",  # e.g. https://raw.githubusercontent.com/<owner>/<repo>/main/config.json
)
REFRESH_SECONDS = int(os.environ.get("REMOTE_CONFIG_REFRESH_SECONDS", "300"))
FETCH_TIMEOUT = float(os.environ.get("REMOTE_CONFIG_FETCH_TIMEOUT", "5"))

DEFAULT_CONFIG = {
    "maintenance": {"active": False, "message": ""},
    "retry": {
        "max_attempts": 2,       # total attempts per platform extraction
        "backoff_seconds": 1.5,  # base delay, doubled each retry
    },
    "platforms": {
        # Per-platform kill switch, independent of code deploys.
        "youtube": True,
        "facebook": True,
        "instagram": True,
        "tiktok": True,
        "twitter": True,
        "pinterest": True,
        "terabox": True,
        "threads": True,
        "likee": True,
    },
    # APK remote-config shape: api.vpsUrl is tried before the built-in
    # Vercel base. HTTPS only here -- the APK's cleartext IP exception and
    # device-id reporting are deliberately NOT replicated.
    "api": {"vpsUrl": ""},
    "extra_allowed_domains": [],  # additive only; still validated normally
    "resolvers": {},  # optional per-platform external resolver config (Nayan-style fallback)
    "updated_at": None,
}

_lock = threading.RLock()
_state = {
    "config": dict(DEFAULT_CONFIG),
    "last_fetch_ok": False,
    "last_fetch_at": 0.0,
    "last_error": None,
    "source": "builtin-default",
}


def _merge_safe(remote: dict) -> dict:
    """Merge remote JSON onto defaults, ignoring unknown/unsafe keys."""
    merged = json.loads(json.dumps(DEFAULT_CONFIG))  # deep copy

    if not isinstance(remote, dict):
        return merged

    maint = remote.get("maintenance")
    if isinstance(maint, dict):
        merged["maintenance"]["active"] = bool(maint.get("active", False))
        merged["maintenance"]["message"] = str(maint.get("message") or "")[:300]

    retry = remote.get("retry")
    if isinstance(retry, dict):
        try:
            attempts = int(retry.get("max_attempts", merged["retry"]["max_attempts"]))
            merged["retry"]["max_attempts"] = max(1, min(attempts, 5))
        except (TypeError, ValueError):
            pass
        try:
            backoff = float(retry.get("backoff_seconds", merged["retry"]["backoff_seconds"]))
            merged["retry"]["backoff_seconds"] = max(0.0, min(backoff, 10.0))
        except (TypeError, ValueError):
            pass

    platforms = remote.get("platforms")
    if isinstance(platforms, dict):
        for key in merged["platforms"]:
            if key in platforms:
                merged["platforms"][key] = bool(platforms[key])
        # YouTube *file extraction* stays disabled in main.py regardless of
        # this flag; this only controls metadata/format listing.

    extra_domains = remote.get("extra_allowed_domains")
    if isinstance(extra_domains, list):
        cleaned = []
        for item in extra_domains:
            if isinstance(item, str) and 1 <= len(item) <= 255 and "/" not in item:
                cleaned.append(item.lower().strip())
        merged["extra_allowed_domains"] = cleaned[:20]

    api = remote.get("api")
    if isinstance(api, dict):
        vps_url = api.get("vpsUrl")
        if isinstance(vps_url, str) and vps_url.startswith("https://") and len(vps_url) <= 300:
            merged["api"]["vpsUrl"] = vps_url.rstrip("/")

    resolvers = remote.get("resolvers")
    if isinstance(resolvers, dict):
        cleaned_resolvers = {}
        for platform, entry in resolvers.items():
            if not isinstance(platform, str) or not isinstance(entry, dict):
                continue
            base_url = entry.get("base_url")
            if not isinstance(base_url, str) or not base_url.startswith("https://"):
                continue  # only accept https base URLs, never http or non-string
            cleaned_entry = {"base_url": base_url}
            for key in ("resolve_path", "file_path", "mp3_path"):
                value = entry.get(key)
                if isinstance(value, str) and value.startswith("/") and len(value) <= 100:
                    cleaned_entry[key] = value
            cleaned_resolvers[platform.lower()[:30]] = cleaned_entry
        merged["resolvers"] = cleaned_resolvers

    merged["updated_at"] = remote.get("updated_at") if isinstance(remote.get("updated_at"), str) else None
    return merged


def _fetch_once() -> None:
    if not CONFIG_URL:
        return
    try:
        req = urllib.request.Request(
            CONFIG_URL,
            headers={"User-Agent": "video-downloader-backend/1.0", "Cache-Control": "no-cache"},
        )
        with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT) as resp:
            if resp.status != 200:
                raise RuntimeError(f"HTTP {resp.status}")
            raw = resp.read(1024 * 64)  # cap at 64KB; this is a tiny config file
        data = json.loads(raw.decode("utf-8", errors="replace"))
        merged = _merge_safe(data)
        with _lock:
            _state["config"] = merged
            _state["last_fetch_ok"] = True
            _state["last_fetch_at"] = time.time()
            _state["last_error"] = None
            _state["source"] = "remote"
        logger.info("Remote config refreshed successfully.")
    except (URLError, HTTPError, TimeoutError, ValueError, RuntimeError, OSError) as exc:
        with _lock:
            _state["last_fetch_ok"] = False
            _state["last_fetch_at"] = time.time()
            _state["last_error"] = f"{type(exc).__name__}: {exc}"
        logger.warning("Remote config fetch failed, keeping last known-good config: %s", exc)


def _refresh_loop() -> None:
    # Fetch once immediately, then on an interval, forever.
    _fetch_once()
    while True:
        time.sleep(max(30, REFRESH_SECONDS))
        _fetch_once()


_started = False


def start_background_refresh() -> None:
    global _started
    with _lock:
        if _started or not CONFIG_URL:
            return
        _started = True
    thread = threading.Thread(target=_refresh_loop, name="remote-config-refresh", daemon=True)
    thread.start()


def get_config() -> dict:
    with _lock:
        return json.loads(json.dumps(_state["config"]))  # defensive copy


def get_status() -> dict:
    with _lock:
        return {
            "configured": bool(CONFIG_URL),
            "source": _state["source"],
            "last_fetch_ok": _state["last_fetch_ok"],
            "last_fetch_at": _state["last_fetch_at"],
            "last_error": _state["last_error"],
            "refresh_seconds": REFRESH_SECONDS,
        }


def is_platform_enabled(extractor_key: str | None) -> bool:
    if not extractor_key:
        return True
    key = extractor_key.lower()
    config = get_config()
    platforms = config.get("platforms", {})
    mapping = {
        "youtube": "youtube",
        "facebook": "facebook",
        "instagram": "instagram",
        "tiktok": "tiktok",
        "twitter": "twitter",
        "x": "twitter",
        "pinterest": "pinterest",
    }
    for needle, flag in mapping.items():
        if needle in key:
            return bool(platforms.get(flag, True))
    return True
