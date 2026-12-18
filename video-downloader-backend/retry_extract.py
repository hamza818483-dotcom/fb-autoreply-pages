"""Retry + fallback wrapper around yt-dlp extraction.

Goal: the same resilience idea as the Nayan-style apps (retry a platform
a couple of times, try an alternate extraction strategy if the first one
fails) but built on yt-dlp's own extractor_args / client selection instead
of an opaque third-party resolver API. Everything here still goes through
this service's own extract_video_info() formatting and safety checks.
"""

from __future__ import annotations

import logging
import time
from typing import Callable

from yt_dlp.utils import DownloadError

import remote_config

logger = logging.getLogger("video_extractor.retry")

# Alternate yt-dlp extractor_args to try, per platform, in order, after the
# default (no extra args) attempt fails. Each dict is merged into the
# yt-dlp options' "extractor_args" for the retry attempt only.
FALLBACK_STRATEGIES: dict[str, list[dict]] = {
    "youtube": [
        {"youtube": {"player_client": ["android"]}},
        {"youtube": {"player_client": ["ios"]}},
        {"youtube": {"player_client": ["web_safari"]}},
    ],
    "tiktok": [
        {"tiktok": {"api_hostname": "api22-normal-c-useast2a.tiktokv.com"}},
    ],
    # Facebook/Instagram/Twitter/Pinterest: yt-dlp doesn't expose useful
    # alternate client args for these the way it does for YouTube/TikTok,
    # so a retry with default args (transient network/rate-limit recovery)
    # is the fallback for them.
}


def _platform_key(url: str) -> str:
    url = url.lower()
    if "youtube" in url or "youtu.be" in url:
        return "youtube"
    if "tiktok" in url:
        return "tiktok"
    if "facebook" in url or "fb.watch" in url:
        return "facebook"
    if "instagram" in url:
        return "instagram"
    if "twitter" in url or "x.com" in url:
        return "twitter"
    if "pinterest" in url or "pin.it" in url:
        return "pinterest"
    return "unknown"


def _is_retryable(exc: Exception) -> bool:
    message = str(exc).lower()
    non_retryable_markers = (
        "private", "login", "sign in", "unavailable", "removed",
        "unsupported url", "no suitable extractor", "copyright",
    )
    if any(marker in message for marker in non_retryable_markers):
        return False
    return True


def extract_with_retry(
    source_url: str,
    base_extract_fn: Callable[[str, dict | None], dict],
) -> dict:
    """Call base_extract_fn(source_url, extra_extractor_args) with retry +
    per-platform fallback client args, honoring remote_config retry tuning.
    """
    config = remote_config.get_config()
    retry_cfg = config.get("retry", {})
    max_attempts = int(retry_cfg.get("max_attempts", 2))
    backoff = float(retry_cfg.get("backoff_seconds", 1.5))

    platform = _platform_key(source_url)
    fallback_args_list = FALLBACK_STRATEGIES.get(platform, [])

    # Attempt plan: first the default (no extra args), then up to
    # (max_attempts - 1) more attempts drawing from the fallback list,
    # repeating the last fallback with a plain retry if the list runs out.
    attempts: list[dict | None] = [None]
    for i in range(max_attempts - 1):
        if i < len(fallback_args_list):
            attempts.append(fallback_args_list[i])
        else:
            attempts.append(None)  # plain retry, e.g. for transient rate limits

    last_exc: Exception | None = None
    for attempt_index, extra_args in enumerate(attempts):
        try:
            if attempt_index > 0:
                delay = backoff * (2 ** (attempt_index - 1))
                if delay > 0:
                    time.sleep(min(delay, 10.0))
                logger.info(
                    "Retrying extraction for platform=%s attempt=%d/%d (fallback_args=%s)",
                    platform, attempt_index + 1, len(attempts), bool(extra_args),
                )
            return base_extract_fn(source_url, extra_args)
        except DownloadError as exc:
            last_exc = exc
            if not _is_retryable(exc):
                raise
            continue
        except Exception as exc:  # noqa: BLE001 - re-raise after exhausting attempts
            last_exc = exc
            if not _is_retryable(exc):
                raise
            continue

    assert last_exc is not None
    raise last_exc
