"""Unit tests for the Nayan APK-style resolver system (no network)."""

import unittest
from unittest.mock import patch

import external_resolver as er
import facebook_scraper as fb
import remote_config


class GenericAlldownTest(unittest.TestCase):
    def test_facebook_high_low(self):
        payload = {"status": True, "data": {
            "title": "FB Video", "low": "https://cdn.example/sd.mp4",
            "high": "https://cdn.example/hd.mp4",
            "thumbnail": "https://cdn.example/thumb.jpg",
        }}
        with patch.object(er, "_get_from_bases", return_value=payload) as get:
            result = er.resolve_generic("https://www.facebook.com/watch?v=123", "facebook")
        self.assertIn("/alldown?url=", get.call_args.args[0])
        self.assertEqual([m["quality"] for m in result["medias"]], ["High", "Low"])
        self.assertEqual(result["title"], "FB Video")

    def test_single_link_fills_high_and_low_and_unsplash_rejected(self):
        payload = {"status": True, "data": {
            "title": "null", "video": "https://cdn.example/v.mp4",
            "thumbnail": "https://images.unsplash.com/photo",
        }}
        with patch.object(er, "_get_from_bases", return_value=payload):
            result = er.resolve_generic("https://www.instagram.com/reel/abc", "instagram")
        self.assertEqual(len(result["medias"]), 2)
        self.assertEqual(result["medias"][0]["url"], result["medias"][1]["url"])
        self.assertIsNone(result["thumbnail"])

    def test_status_false_raises(self):
        with patch.object(er, "_get_from_bases", return_value={"status": False, "error": "nope"}):
            with self.assertRaises(er.ResolverError):
                er.resolve_generic("https://www.facebook.com/watch?v=1", "facebook")


class TikTokTest(unittest.TestCase):
    def test_video_and_images(self):
        payload = {"status": True, "data": {
            "title": "Tik", "thumbnail": "https://cdn.example/t.jpg",
            "video": "https://cdn.example/t.mp4",
            "images": ["https://cdn.example/1.jpg", {"url": "https://cdn.example/2.jpg"}],
        }}
        with patch.object(er, "_get_from_bases", return_value=payload):
            result = er.resolve_tiktok("https://vm.tiktok.com/abc/")
        self.assertEqual([m["quality"] for m in result["medias"]], ["High", "Low"])
        self.assertEqual(result["medias"][0]["url"], result["medias"][1]["url"])
        self.assertEqual(len(result["images"]), 2)

    def test_retries_three_times(self):
        with patch.object(er, "_get_from_bases", side_effect=er.ResolverError("down")) as get, \
                patch.object(er.time, "sleep") as sleep:
            with self.assertRaises(er.ResolverError):
                er.resolve_tiktok("https://www.tiktok.com/@a/video/1")
        self.assertEqual(get.call_count, 3)
        self.assertEqual(sleep.call_count, 2)


class TeraBoxTest(unittest.TestCase):
    def test_videos_and_streams(self):
        payload = {"success": True, "videos": [{
            "name": "Movie", "size": 12345, "quality": "720p",
            "thumbnail": "https://cdn.example/m.jpg",
            "downloadUrl": "https://cdn.example/movie.mp4",
            "fast_stream_url": {"720p": "https://cdn.example/stream.m3u8"},
        }]}
        with patch.object(er, "_get_from_bases", return_value=payload) as get:
            result = er.resolve_terabox("https://terabox.com/s/abc")
        self.assertIn("/nayan/iterav3?url=", get.call_args.args[0])
        self.assertEqual(result["title"], "Movie")
        self.assertEqual(len(result["medias"]), 2)


class YouTubeTest(unittest.TestCase):
    def test_prepared_qualities_and_audio(self):
        er._yt_cache.clear()
        payload = {
            "title": "YT Title", "durationSeconds": 95,
            "formats": [{"formatId": "video:720", "sizeBytes": 999}],
            "prepared": {
                "video:720": {"status": "ready", "token": "tok720"},
                "video:360": {"status": "ready", "url": "https://cdn.example/360.mp4"},
                "video:1080": {"status": "processing", "token": "nope"},
                "audio:140": {"status": "ready", "token": "tokaudio"},
                "m4a:140": {"status": "ready", "saveUrl": "https://cdn.example/a.m4a"},
            },
        }
        with patch.object(er, "_http_post_json", return_value=payload) as post:
            result = er.resolve_youtube("https://youtu.be/dQw4w9WgXcQ")
        self.assertEqual(post.call_args.args[1], {"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"})
        qualities = [m["quality"] for m in result["medias"]]
        self.assertEqual(qualities[:2], ["720p HD", "360p"])
        self.assertIn("MP3 320kbps", qualities)
        self.assertIn("M4A 128kbps", qualities)
        self.assertEqual(result["medias"][0]["filesize"], 999)
        self.assertTrue(result["thumbnail"].endswith("/sddefault.jpg"))


    def test_empty_status_and_nested_prepared(self):
        # APK ytdlPick allows empty status; only non-ready is rejected.
        er._yt_cache.clear()
        payload = {"data": {"title": "Nested", "prepared": {
            "video:720": {"token": "tok720"},
            "video:360": {"status": "", "url": "https://cdn.example/360.mp4"},
        }}}
        with patch.object(er, "_http_post_json", return_value=payload):
            result = er.resolve_youtube("https://youtu.be/abcdefghijk")
        self.assertEqual([m["quality"] for m in result["medias"]], ["720p HD", "360p"])
        self.assertEqual(result["title"], "Nested")

    def test_retry_until_ready(self):
        er._yt_cache.clear()
        preparing = {"prepared": {"video:720": {"status": "preparing", "token": "x"}}}
        ready = {"prepared": {"video:720": {"status": "ready", "token": "tok"}}}
        with patch.object(er, "_http_post_json", side_effect=[preparing, preparing, ready]), \
                patch.object(er.time, "sleep"):
            result = er.resolve_youtube("https://youtu.be/abcdefghijk")
        self.assertEqual(result["medias"][0]["quality"], "720p HD")

    def test_extract_id_forms(self):
        self.assertEqual(er.extract_youtube_id("https://www.youtube.com/shorts/abcdefghijk"), "abcdefghijk")
        self.assertIsNone(er.extract_youtube_id("https://www.youtube.com/@channel"))


class FacebookScraperTest(unittest.TestCase):
    def test_hd_sd_and_thumbnail(self):
        html = (
            '<meta property="og:title" content="My FB Video">'
            '<meta property="og:image" content="https://cdn.example/og.jpg">'
            '"browser_native_hd_url":"https:\\/\\/cdn.example\\/hd.mp4?a=1\\u0026b=2"'
            '"browser_native_sd_url":"https:\\/\\/cdn.example\\/sd.mp4"'
        )
        with patch.object(fb, "_http_get", return_value=html):
            result = fb.resolve_facebook_video("https://www.facebook.com/watch?v=123")
        self.assertEqual([m["quality"] for m in result["medias"]], ["HD", "SD"])
        self.assertEqual(result["thumbnail"], "https://cdn.example/og.jpg")
        self.assertIn("a=1&b=2", result["medias"][0]["url"])


class RoutingAndConfigTest(unittest.TestCase):
    def test_detect_platform_host_based(self):
        self.assertEqual(er.detect_platform("https://vm.tiktok.com/x"), "tiktok")
        self.assertEqual(er.detect_platform("https://teraboxapp.com/s/x"), "terabox")
        self.assertIsNone(er.detect_platform("https://evil.example/?next=tiktok.com"))

    def test_remote_config_api_vps_https_only(self):
        merged = remote_config._merge_safe({"api": {"vpsUrl": "http://93.115.106.210:6007"}})
        self.assertEqual(merged["api"]["vpsUrl"], "")
        merged = remote_config._merge_safe({"api": {"vpsUrl": "https://vps.example/"}})
        self.assertEqual(merged["api"]["vpsUrl"], "https://vps.example")


if __name__ == "__main__":
    unittest.main()


class YouTubePreparedViewsTest(unittest.TestCase):
    def test_live_prepared_views_shape(self):
        """Live resolver shape: prepared.views holds the selector map."""
        payload = {
            "videoId": "yG7Z8FbD5Rs",
            "title": "Test",
            "durationSeconds": 212,
            "video": [{"formatId": "720", "height": 720, "sizeBytes": 23700000}],
            "prepared": {"ttlMs": 600000, "views": {
                "video:720": {"status": "ready", "url": "https://ytdownloader.tech/api/file?token=<redacted>", "formatId": "720"},
                "m4a:140": {"status": "ready", "url": "https://ytdownloader.tech/api/file?token=<redacted>"},
                "audio:140": {"status": "ready", "token": "tok"},
            }},
        }
        er._yt_cache.clear()
        with patch.object(er, "_http_post_json", return_value=payload):
            result = er._resolve_youtube_once("https://youtu.be/yG7Z8FbD5Rs")
        ids = [m["format_id"] for m in result["medias"]]
        self.assertIn("youtube-720", ids)
        self.assertIn("youtube-m4a-128", ids)
        self.assertIn("youtube-mp3-320", ids)
        self.assertEqual(result["medias"][0]["filesize"], 23700000)
