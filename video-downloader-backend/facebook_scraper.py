"""Self-hosted Facebook public video scraper (no cookie, no third-party API).

Facebook has no public resolver host the way YouTube does via
ytdownloader.tech — every "fbdown"-style tool out there either requires a
login cookie or scrapes mbasic.facebook.com's lightweight HTML directly.
This module does the latter: it fetches the mbasic (no-JS, low-bandwidth)
version of a public video/post page and pulls the HD/SD MP4 URLs that
Facebook embeds directly in that HTML — no login required for public videos.

This is the same technique yt-dlp's own Facebook extractor and most
"fbdown2"-style tools use under the hood; it only works for videos that do
not require login to view (private/friends-only videos will fail, same as
any cookie-less method).

LIMITATIONS:
- Public videos only. Private/friends-only content returns an error.
- Facebook can change mbasic's HTML at any time without notice; the regexes
  below may need updating if extraction starts failing.
- No official API, no SLA. Treat failures as "try again later" errors.
"""

from __future__ import annotations

import html
import logging
import re
import urllib.request
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse

logger = logging.getLogger("video_extractor.facebook_scraper")

REQUEST_TIMEOUT = 12.0
USER_AGENT = (
    "Mozilla/5.0 (Linux; Android 10; SM-G960F) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/91.0.4472.120 Mobile Safari/537.36"
)

# Facebook embeds these as JSON-escaped fields in mbasic/HTML/graphql blobs,
# e.g. "browser_native_hd_url":"https:\/\/video...mp4?..."
_HD_PATTERNS = [
    r'"browser_native_hd_url":"([^"]+)"',
    r'"playable_url_quality_hd":"([^"]+)"',
    r'hd_src\s*:\s*"([^"]+)"',
    r'hd_src_no_ratelimit\s*:\s*"([^"]+)"',
]
_SD_PATTERNS = [
    r'"browser_native_sd_url":"([^"]+)"',
    r'"playable_url":"([^"]+)"',
    r'sd_src\s*:\s*"([^"]+)"',
    r'sd_src_no_ratelimit\s*:\s*"([^"]+)"',
]
_TITLE_PATTERNS = [
    r'<meta[^>]+property="og:title"[^>]+content="([^"]+)"',
    r'<title[^>]*>([^<]+)</title>',
    r'"name":"((?:[^"\\]|\\.)*?)","type_name"',
]
_THUMBNAIL_PATTERNS = [
    r'<meta[^>]+property="og:image"[^>]+content="([^"]+)"',
    r'"thumbnail_url":"([^"]+)"',
    r'"preferred_thumbnail"[^}]*"uri":"([^"]+)"',
]


class FacebookScrapeError(RuntimeError):
    """Raised when the public page could not be fetched or parsed."""


def _to_mbasic(source_url: str) -> str:
    parsed = urlparse(source_url)
    if (parsed.hostname or "").lower() == "fb.watch":
        # fb.watch/<code> only works after following the redirect to the
        # canonical facebook.com URL; mbasic.facebook.com/<code> does not.
        req = urllib.request.Request(source_url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
                parsed = urlparse(resp.geturl())
        except (HTTPError, URLError) as exc:
            raise FacebookScrapeError(f"Could not resolve fb.watch link: {exc}") from exc
    # Normalize any facebook.com/fb.watch host to mbasic.facebook.com, which
    # serves plain HTML with the video URLs inline (no JS execution needed).
    path = parsed.path or "/"
    query = f"?{parsed.query}" if parsed.query else ""
    return f"https://mbasic.facebook.com{path}{query}"


def _unescape(url: str) -> str:
    # Facebook JSON-escapes forward slashes and HTML-entity-encodes & in
    # these embedded strings.
    url = url.replace("\\/", "/").replace("\\u0026", "&")
    return html.unescape(url)


def _http_get(url: str) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept-Language": "en-US,en;q=0.9",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
            if resp.status != 200:
                raise FacebookScrapeError(f"Facebook returned HTTP {resp.status}.")
            raw = resp.read(2 * 1024 * 1024)  # cap: 2 MB of HTML is plenty
    except HTTPError as exc:
        raise FacebookScrapeError(f"Facebook returned HTTP {exc.code}.") from exc
    except URLError as exc:
        raise FacebookScrapeError(f"Could not reach Facebook: {exc.reason}") from exc
    return raw.decode("utf-8", errors="replace")


def _first_match(patterns: list[str], text: str) -> str | None:
    for pattern in patterns:
        match = re.search(pattern, text)
        if match:
            return _unescape(match.group(1))
    return None


def resolve_facebook_video(source_url: str) -> dict:
    """Fetch a public Facebook video/post URL and return its direct MP4
    links. Raises FacebookScrapeError if the video is private, removed, or
    Facebook's markup no longer matches the known patterns."""
    mbasic_url = _to_mbasic(source_url)
    logger.info("Fetching Facebook mbasic page for scraping")
    html_text = _http_get(mbasic_url)

    if "login" in html_text.lower()[:2000] and "checkpoint" in html_text.lower()[:4000]:
        raise FacebookScrapeError(
            "This video requires a logged-in Facebook session to view (private, "
            "age-restricted, or login-walled). Public videos only are supported."
        )

    hd_url = _first_match(_HD_PATTERNS, html_text)
    sd_url = _first_match(_SD_PATTERNS, html_text)

    if not hd_url and not sd_url:
        raise FacebookScrapeError(
            "Could not find a playable video URL on this page. The video may be "
            "private, removed, or Facebook's page layout has changed."
        )

    title = _first_match(_TITLE_PATTERNS, html_text) or "Facebook Video"

    medias = []
    if hd_url:
        medias.append({
            "format_id": "facebook-hd",
            "url": hd_url,
            "ext": "mp4",
            "quality": "HD",
            "resolution": "HD",
            "height": None,
            "width": None,
            "filesize": None,
            "vcodec": "unknown",
            "acodec": "unknown",
            "source": "facebook_scraper",
        })
    if sd_url and sd_url != hd_url:
        medias.append({
            "format_id": "facebook-sd",
            "url": sd_url,
            "ext": "mp4",
            "quality": "SD",
            "resolution": "SD",
            "height": None,
            "width": None,
            "filesize": None,
            "vcodec": "unknown",
            "acodec": "unknown",
            "source": "facebook_scraper",
        })

    thumbnail = _first_match(_THUMBNAIL_PATTERNS, html_text)
    return {
        "title": html.unescape(title)[:300],
        "author": None,
        "thumbnail": thumbnail,
        "duration": None,
        "platform": "Facebook",
        "images": [thumbnail] if thumbnail else [],
        "medias": medias,
        "resolved_via": "facebook_scraper",
    }
