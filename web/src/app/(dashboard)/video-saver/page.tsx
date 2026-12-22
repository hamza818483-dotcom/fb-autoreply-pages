"use client";
export const runtime = "edge";

import * as React from "react";
import { ALL_FORMATS, BlobSource, BufferTarget, Conversion, Input as MediaInput, Mp4OutputFormat, Output, Quality, UrlSource } from "mediabunny";
import {
  Download,
  Scissors,
  X,
  Link2,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  History,
  Share2,
  PlayCircle,
  Camera,
  Music2,
  FileVideo,
  Trash2,
  Pause,
  Play,
  RotateCcw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { useAuth } from "@/components/providers/auth-provider";

/* ----------------------------------------------------------------------
 * Shared helpers
 * ------------------------------------------------------------------- */

// Present only inside the FB AutoReply Android app's WebView (see
// android/.../VideoSaverBridge.kt). In a normal browser this is
// undefined and callers fall back to a regular <a download> link.
declare global {
  interface Window {
    AndroidVideoSaver?: {
      saveFromUrl: (url: string, fileName: string) => void;
      saveFromBase64: (base64: string, fileName: string) => void;
    };
  }
}

const VIDEO_DOWNLOADER_API = process.env.NEXT_PUBLIC_VIDEO_DOWNLOADER_URL?.replace(/\/+$/, "");

function getDownloadUrl(sourceUrl: string): string {
  if (detectPlatform(sourceUrl) === "direct") return sourceUrl;
  if (!VIDEO_DOWNLOADER_API) throw new Error("Backend সেটআপ করা হয়নি। NEXT_PUBLIC_VIDEO_DOWNLOADER_URL configure করুন।");
  return `${VIDEO_DOWNLOADER_API}/download?url=${encodeURIComponent(sourceUrl)}`;
}

function isAndroidAppWebView(): boolean {
  return typeof window !== "undefined" && !!window.AndroidVideoSaver;
}

/** Saves a direct video URL. Inside the Android app this lands as a real
 * .mp4 in Movies/FBAutoReply via MediaStore; in a browser it's a normal
 * file download. */
function saveVideoFromUrl(url: string, fileName: string) {
  if (isAndroidAppWebView()) {
    window.AndroidVideoSaver!.saveFromUrl(url, fileName);
    return true;
  }
  return false;
}

/** Saves an in-browser-produced video (e.g. Clip Maker's trimmed blob) as
 * a real .mp4 in Movies/FBAutoReply when running inside the Android app. */
async function saveVideoFromBlob(blob: Blob, fileName: string) {
  if (!isAndroidAppWebView()) return false;
  const base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
  window.AndroidVideoSaver!.saveFromBase64(base64, fileName);
  return true;
}

type Platform = "facebook" | "youtube" | "instagram" | "tiktok" | "terabox" | "threads" | "likee" | "direct" | "unknown";

function detectPlatform(url: string): Platform {
  const u = url.trim().toLowerCase();
  if (!u) return "unknown";
  if (/\.(mp4|webm|mov|m4v)(\?.*)?$/.test(u)) return "direct";
  if (/(facebook\.com|fb\.watch)/.test(u)) return "facebook";
  if (/(youtube\.com|youtu\.be)/.test(u)) return "youtube";
  if (/instagram\.com/.test(u)) return "instagram";
  if (/tiktok\.com/.test(u)) return "tiktok";
  if (/(terabox\.com|1024terabox\.com|teraboxapp\.com)/.test(u)) return "terabox";
  if (/threads\.(net|com)/.test(u)) return "threads";
  if (/likee\.(video|com)/.test(u)) return "likee";
  return "unknown";
}

function isValidUrl(url: string) {
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const PLATFORM_META: Record<Platform, { label: string; icon: React.ElementType; supported: boolean }> = {
  facebook: { label: "Facebook", icon: Share2, supported: true },
  youtube: { label: "YouTube", icon: PlayCircle, supported: true },
  instagram: { label: "Instagram", icon: Camera, supported: true },
  tiktok: { label: "TikTok", icon: Music2, supported: true },
  terabox: { label: "TeraBox", icon: FileVideo, supported: true },
  threads: { label: "Threads", icon: Share2, supported: true },
  likee: { label: "Likee", icon: Music2, supported: true },
  direct: { label: "Direct Video File", icon: FileVideo, supported: true },
  unknown: { label: "অজানা লিংক", icon: Link2, supported: false },
};

type HistoryItem = {
  id: string;
  name: string;
  platform: Platform;
  status: "ready" | "unsupported" | "error" | "downloaded";
  at: number;
  // সফল fetch হলে মূল URL আর পুরো result (medias সহ) সংরক্ষণ করা হয়, যাতে
  // Download History থেকে ক্লিক করে আবার দেখা/ডাউনলোড করা যায়, আগে পেজ না
  // reload করেও বা API আবার call না করেও।
  originalUrl?: string;
  result?: DownloaderResult;
};

const SAVER_HISTORY_KEY = "video-saver:history";
const QUOTA_STORAGE_KEY = "video-saver:rapidapi-quota";

type RapidApiQuota = {
  limit: number | null;
  remaining: number | null;
  reset: number | null;
  at: number;
};

function loadQuota(): RapidApiQuota | null {
  try {
    const raw = window.localStorage.getItem(QUOTA_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as RapidApiQuota;
  } catch {
    return null;
  }
}

function saveQuota(q: RapidApiQuota) {
  try {
    window.localStorage.setItem(QUOTA_STORAGE_KEY, JSON.stringify(q));
  } catch {
    // ignore storage errors (private mode, quota exceeded, etc.)
  }
}

function parseQuotaFromHeaders(headers: Headers): RapidApiQuota | null {
  const limit = headers.get("x-ratelimit-requests-limit");
  const remaining = headers.get("x-ratelimit-requests-remaining");
  const reset = headers.get("x-ratelimit-requests-reset");
  if (limit === null && remaining === null && reset === null) return null;
  return {
    limit: limit !== null ? Number(limit) : null,
    remaining: remaining !== null ? Number(remaining) : null,
    reset: reset !== null ? Number(reset) : null,
    at: Date.now(),
  };
}
const CLIP_HISTORY_KEY = "video-saver:clip-history";

function loadHistory(key: string): HistoryItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as HistoryItem[]) : [];
  } catch {
    return [];
  }
}

function pushHistory(key: string, item: HistoryItem) {
  const current = loadHistory(key);
  const next = [item, ...current].slice(0, 25);
  window.localStorage.setItem(key, JSON.stringify(next));
  return next;
}


/* Refresh persistence: link/result/thumbnail (localStorage) and the
 * in-progress download bytes (IndexedDB) survive a page refresh, so a
 * download auto-resumes from the exact byte instead of stopping. */
const SAVER_SESSION_KEY = "video-saver:session-v1";
const SAVER_DOWNLOAD_KEY = "video-saver:download-v1";
const SAVER_TAB_KEY = "video-saver:tab-v1";

function idbOpen(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("video-saver-downloads", 1);
    req.onupgradeneeded = () => { req.result.createObjectStore("chunks", { autoIncrement: true }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbAddChunk(blob: Blob) {
  const db = await idbOpen();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("chunks", "readwrite");
    tx.objectStore("chunks").add(blob);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}
async function idbLoadChunks(): Promise<Uint8Array[]> {
  const db = await idbOpen();
  const blobs = await new Promise<Blob[]>((resolve, reject) => {
    const req = db.transaction("chunks", "readonly").objectStore("chunks").getAll();
    req.onsuccess = () => resolve((req.result || []) as Blob[]);
    req.onerror = () => reject(req.error);
  });
  db.close();
  const out: Uint8Array[] = [];
  for (const b of blobs) out.push(new Uint8Array(await b.arrayBuffer()));
  return out;
}
async function idbClearChunks() {
  try {
    const db = await idbOpen();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("chunks", "readwrite");
      tx.objectStore("chunks").clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch { /* storage unavailable: in-memory download still works */ }
}

/* ----------------------------------------------------------------------
 * Tabs shell
 * ------------------------------------------------------------------- */

type Tab = "saver" | "downloads" | "cutter";

export default function VideoSaverPage() {
  const { profile } = useAuth();
  const [tab, setTabState] = React.useState<Tab>("saver");
  React.useEffect(() => {
    const saved = window.localStorage.getItem(SAVER_TAB_KEY);
    if (saved === "saver" || saved === "downloads" || saved === "cutter") setTabState(saved);
  }, []);
  const setTab = (t: Tab) => { setTabState(t); try { window.localStorage.setItem(SAVER_TAB_KEY, t); } catch {} };

  if (profile?.role !== "super_admin") {
    return (
      <div className="text-[13px] px-3.5 py-3 rounded-xl bg-destructive/10 text-destructive border border-destructive/20">
        এই ফিচার শুধুমাত্র অ্যাডমিনদের জন্য উপলব্ধ।
      </div>
    );
  }

  return (
    <div className="w-full min-w-0 max-w-full overflow-x-clip">
      <h1 className="text-lg font-bold tracking-tight mb-1 break-words">Video Saver</h1>
      <p className="w-full min-w-0 text-[13px] text-muted-foreground mb-4 break-words">
        সরাসরি ভিডিও ফাইল ডাউনলোড করুন অথবা নিজের ভিডিও থেকে ক্লিপ তৈরি করুন।
      </p>

      <div className="flex w-full min-w-0 max-w-full gap-2 mb-4 bg-muted rounded-xl p-1 overflow-hidden">
        <button
          onClick={() => setTab("saver")}
          className={`flex-1 min-w-0 h-9 rounded-lg px-1 text-center text-[13px] font-semibold flex items-center justify-center gap-1.5 transition-all ${
            tab === "saver" ? "bg-card shadow-sm text-foreground" : "text-muted-foreground"
          }`}
        >
          <Download size={15} /> ভিডিও সেভার
        </button>
        <button
          onClick={() => setTab("downloads")}
          className={`flex-1 min-w-0 h-9 rounded-lg px-1 text-center text-[13px] font-semibold flex items-center justify-center gap-1.5 transition-all ${
            tab === "downloads" ? "bg-card shadow-sm text-foreground" : "text-muted-foreground"
          }`}
        >
          <Download size={15} /> Downloads
        </button>
        <button
          onClick={() => setTab("cutter")}
          className={`flex-1 min-w-0 h-9 rounded-lg px-1 text-center text-[13px] font-semibold flex items-center justify-center gap-1.5 transition-all ${
            tab === "cutter" ? "bg-card shadow-sm text-foreground" : "text-muted-foreground"
          }`}
        >
          <Scissors size={15} /> ভিডিও কাটার
        </button>
      </div>

      {/* Keep every tab mounted so switching tabs never stops a download,
          fetch or clip job running in another tab. */}
      <div className={tab === "saver" ? "" : "hidden"}><SaverTab /></div>
      <div className={tab === "downloads" ? "" : "hidden"}><DownloadsTab /></div>
      <div className={tab === "cutter" ? "" : "hidden"}><CutterTab /></div>
    </div>
  );
}

/* ----------------------------------------------------------------------
 * Tab 1: Video Saver (URL paste → validate → platform detect → download)
 * ------------------------------------------------------------------- */

type DownloaderMedia = {
  format_id?: string;
  quality?: string;
  type: string;
  extension: string;
  data_size?: number;
  url: string;
};

type DownloaderResult = {
  provider?: "RAPIDAPI" | "SELF_HOSTED" | "NAYAN";
  duration?: number;
  images?: string[];
  download_supported?: boolean;
  notice?: string;
  title?: string;
  author?: string;
  thumbnail?: string;
  medias?: DownloaderMedia[];
};

function formatQuality(q?: string) {
  if (!q) return "Standard";
  return q
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function formatFileSize(bytes?: number) {
  if (!bytes) return "Unknown Size";
  const k = 1024;
  const sizes = ["Bytes", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

function getYouTubeId(url: string) {
  const m = url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?[^#]*v=|shorts\/|live\/|embed\/|v\/))([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

async function forceDownload(url: string, filename: string) {
  try {
    const res = await fetch(url);
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  } catch {
    window.open(url, "_blank");
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function friendlyFetchError(status: number, message?: string) {
  if (status === 429) return "Server ব্যস্ত আছে, একটু পরে আবার Fetch দিন।";
  if (status === 401 || status === 403) return message || "Permission/token সমস্যার কারণে ভিডিও আনা যায়নি।";
  if (status === 404) return message || "ভিডিওটি পাওয়া যায়নি — link ঠিক আছে কিনা দেখুন।";
  if (status >= 500) return message || "Server সাময়িকভাবে সাড়া দিচ্ছে না। আবার চেষ্টা করুন।";
  return message || `ভিডিও আনা যায়নি (HTTP ${status})।`;
}

async function fetchVideoInfoWithRetry(
  body: { url: string; mode: "rapidapi" | "own" | "seal" },
  onRetry: (attempt: number) => void,
  onQuota: (headers: Headers) => void,
) {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch("/api/video-downloader", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      onQuota(res.headers);
      const data = await res.json().catch(() => ({}));
      if (res.ok && !data.error) return data;
      const retryable = data.retryable === true || [429, 502, 503, 504].includes(res.status);
      lastError = new Error(friendlyFetchError(res.status, data.message));
      if (!retryable || attempt === 3) throw lastError;
    } catch (e) {
      lastError = e instanceof Error ? e : new Error("Network সমস্যা হয়েছে।");
      const permanent = /Permission|পাওয়া যায়নি|সঠিক|supported/i.test(lastError.message);
      if (permanent || attempt === 3) throw lastError;
    }
    onRetry(attempt + 1);
    await sleep(2500 * 2 ** (attempt - 1));
  }
  throw lastError || new Error("ভিডিও আনা যায়নি।");
}

type ManagedDownload = {
  idx: number;
  received: number;
  total: number | null;
  status: "downloading" | "paused" | "error";
  message?: string;
};

function SaverTab() {
  const [url, setUrl] = React.useState("");
  const [mode, setMode] = React.useState<"rapidapi" | "own" | "seal">("own");
  const [loading, setLoading] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState("");
  const [result, setResult] = React.useState<DownloaderResult | null>(null);
  const [downloadingIdx, setDownloadingIdx] = React.useState<number | null>(null);
  const [retryNotice, setRetryNotice] = React.useState("");
  const [downloadState, setDownloadState] = React.useState<ManagedDownload | null>(null);
  const downloadRef = React.useRef<{
    controller: AbortController | null;
    chunks: Uint8Array[];
    received: number;
    total: number | null;
    media: DownloaderMedia;
    idx: number;
    filename: string;
    paused: boolean;
    cancelled: boolean;
    sourceUrl: string;
    resultSnapshot: DownloaderResult | null;
    pending: Uint8Array[];
    pendingBytes: number;
    idbQueue: Promise<void>;
  } | null>(null);
  const [thumbQuality, setThumbQuality] = React.useState("maxresdefault");
  const [history, setHistory] = React.useState<HistoryItem[]>([]);
  const [quota, setQuota] = React.useState<RapidApiQuota | null>(null);
  const [remoteNotice, setRemoteNotice] = React.useState("");
  const [selectedImages, setSelectedImages] = React.useState<Set<number>>(new Set());
  const [historyFilter, setHistoryFilter] = React.useState<"all" | "videos" | "pictures" | "audios">("all");

  const restoredRef = React.useRef(false);
  const lastMetaSaveRef = React.useRef(0);

  function saveDownloadMeta(status: "downloading" | "paused" | "error") {
    const job = downloadRef.current;
    if (!job) return;
    try {
      window.localStorage.setItem(SAVER_DOWNLOAD_KEY, JSON.stringify({
        idx: job.idx, filename: job.filename, media: job.media, received: job.received,
        total: job.total, status, sourceUrl: job.sourceUrl, result: job.resultSnapshot,
      }));
    } catch {}
  }
  function clearDownloadMeta() {
    try { window.localStorage.removeItem(SAVER_DOWNLOAD_KEY); } catch {}
    void idbClearChunks();
  }
  function flushChunksToIdb() {
    const job = downloadRef.current;
    if (!job || job.pendingBytes === 0) return;
    const blob = new Blob(job.pending as BlobPart[]);
    job.pending = []; job.pendingBytes = 0;
    job.idbQueue = job.idbQueue.then(() => idbAddChunk(blob)).catch(() => {});
  }

  // Restore link / result (thumbnail + view) / scroll / download after refresh.
  React.useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    try { if ("scrollRestoration" in window.history) window.history.scrollRestoration = "manual"; } catch {}
    let savedScroll = 0;
    try {
      const raw = window.localStorage.getItem(SAVER_SESSION_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (typeof saved.url === "string") setUrl(saved.url);
        if (saved.mode === "rapidapi" || saved.mode === "own" || saved.mode === "seal") setMode(saved.mode);
        if (saved.result) setResult(saved.result);
        if (typeof saved.scrollY === "number") savedScroll = saved.scrollY;
      }
    } catch {}
    if (savedScroll > 0) requestAnimationFrame(() => window.scrollTo(0, savedScroll));
    // Resume an interrupted download from the stored bytes.
    (async () => {
      try {
        const raw = window.localStorage.getItem(SAVER_DOWNLOAD_KEY);
        if (!raw) return;
        const meta = JSON.parse(raw);
        if (!meta?.media?.url) return;
        const chunks = await idbLoadChunks().catch(() => [] as Uint8Array[]);
        const received = chunks.reduce((n, c) => n + c.byteLength, 0);
        downloadRef.current = {
          controller: null, chunks, received, total: meta.total ?? meta.media.data_size ?? null,
          media: meta.media, idx: meta.idx ?? 0, filename: meta.filename || "video.mp4",
          paused: meta.status === "paused", cancelled: false,
          sourceUrl: meta.sourceUrl || "", resultSnapshot: meta.result || null,
          pending: [], pendingBytes: 0, idbQueue: Promise.resolve(),
        };
        if (meta.result) setResult(meta.result);
        if (meta.sourceUrl) setUrl(meta.sourceUrl);
        if (meta.status === "downloading") {
          setDownloadState({ idx: meta.idx ?? 0, received, total: meta.total ?? null, status: "downloading" });
          void runManagedDownload();
        } else {
          setDownloadState({ idx: meta.idx ?? 0, received, total: meta.total ?? null, status: meta.status === "error" ? "error" : "paused",
            message: meta.status === "error" ? "Download থেমেছিল — Resume চাপলে আগের জায়গা থেকে আবার শুরু হবে।" : "Paused — Resume চাপলে আগের জায়গা থেকে আবার শুরু হবে।" });
        }
      } catch {}
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist link/mode/result/scroll so refresh brings the same view back.
  React.useEffect(() => {
    if (!restoredRef.current) return;
    try {
      const prev = JSON.parse(window.localStorage.getItem(SAVER_SESSION_KEY) || "{}");
      window.localStorage.setItem(SAVER_SESSION_KEY, JSON.stringify({ ...prev, url, mode, result }));
    } catch {}
  }, [url, mode, result]);
  React.useEffect(() => {
    let ticking = false;
    const onScroll = () => {
      if (ticking) return; ticking = true;
      setTimeout(() => {
        ticking = false;
        try {
          const prev = JSON.parse(window.localStorage.getItem(SAVER_SESSION_KEY) || "{}");
          window.localStorage.setItem(SAVER_SESSION_KEY, JSON.stringify({ ...prev, scrollY: window.scrollY }));
        } catch {}
      }, 250);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  React.useEffect(() => {
    setHistory(loadHistory(SAVER_HISTORY_KEY));
    setQuota(loadQuota());
    // APK remote-config announcement/maintenance banner equivalent.
    fetch("/api/video-downloader").catch(() => {});
    fetch("/config.json")
      .then((r) => r.json())
      .then((cfg) => {
        if (cfg?.maintenance?.active) setRemoteNotice(cfg.maintenance.message || "Maintenance cholche, kichukhon por try korun.");
        else if (cfg?.announcement?.active) setRemoteNotice(cfg.announcement.message || cfg.announcement.title || "");
      })
      .catch(() => {});
  }, []);

  React.useEffect(() => {
    setSelectedImages(new Set((result?.images || []).map((_, i) => i)));
  }, [result]);

  // APK-style prefetch: as soon as a valid link is pasted, resolve it in
  // the background (single-entry cache, like prefetchYouTube) so tapping
  // Fetch feels instant instead of starting the resolve from zero.
  const prefetchRef = React.useRef<{ key: string; promise: Promise<DownloaderResult> } | null>(null);

  function startPrefetch(trimmed: string) {
    const key = `${mode}:${trimmed}`;
    if (prefetchRef.current?.key === key) return prefetchRef.current.promise;
    const promise = fetchVideoInfoWithRetry(
      { url: trimmed, mode },
      () => {},
      (headers) => {
        const parsedQuota = parseQuotaFromHeaders(headers);
        if (parsedQuota) {
          setQuota(parsedQuota);
          saveQuota(parsedQuota);
        }
      },
    ) as Promise<DownloaderResult>;
    promise.catch(() => {
      if (prefetchRef.current?.key === key) prefetchRef.current = null;
    });
    prefetchRef.current = { key, promise };
    return promise;
  }

  const prefetchSkipRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    const trimmed = url.trim();
    if (!isValidUrl(trimmed)) return;
    if (result && prefetchSkipRef.current !== trimmed) { prefetchSkipRef.current = trimmed; return; }
    const timer = setTimeout(() => {
      startPrefetch(trimmed);
    }, 700);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, mode]);

  function clearHistory() {
    window.localStorage.removeItem(SAVER_HISTORY_KEY);
    setHistory([]);
  }

  async function handleFetch() {
    const trimmed = url.trim();
    if (!isValidUrl(trimmed)) {
      setErrorMsg("সঠিক ভিডিও URL দিন।");
      return;
    }
    setErrorMsg("");
    setRetryNotice("");
    setResult(null);
    setLoading(true);
    try {
      const data = await startPrefetch(trimmed);
      setResult(data);
      const h = pushHistory(SAVER_HISTORY_KEY, {
        id: crypto.randomUUID(),
        name: data.title || trimmed,
        platform: detectPlatform(trimmed),
        status: "ready",
        at: Date.now(),
        originalUrl: trimmed,
        result: data,
      });
      setHistory(h);
    } catch (e) {
      setErrorMsg(
        "ভিডিও ফেচ করা যায়নি — " + (e instanceof Error ? e.message : "অজানা সমস্যা হয়েছে।")
      );
      const h = pushHistory(SAVER_HISTORY_KEY, {
        id: crypto.randomUUID(),
        name: trimmed,
        platform: detectPlatform(trimmed),
        status: "error",
        at: Date.now(),
      });
      setHistory(h);
    } finally {
      setLoading(false);
      setRetryNotice("");
    }
  }

  async function runManagedDownload() {
    const job = downloadRef.current;
    if (!job) return;
    job.paused = false;
    job.cancelled = false;
    const controller = new AbortController();
    job.controller = controller;
    setDownloadingIdx(job.idx);
    setDownloadState({ idx: job.idx, received: job.received, total: job.total, status: "downloading" });
    saveDownloadMeta("downloading");
    try {
      const headers: Record<string, string> = {};
      if (job.received > 0) headers.Range = `bytes=${job.received}-`;
      const res = await fetch(job.media.url, { headers, signal: controller.signal });
      if (!res.ok && res.status !== 206) {
        throw new Error(friendlyFetchError(res.status, `Download server HTTP ${res.status} দিয়েছে।`));
      }
      if (job.received > 0 && res.status === 200) {
        // Host Range ignore করেছে — file নষ্ট না করে পরিষ্কার restart.
        job.chunks = [];
        job.received = 0;
        job.pending = []; job.pendingBytes = 0;
        job.idbQueue = job.idbQueue.then(() => idbClearChunks()).catch(() => {});
      }
      const rangeTotal = res.headers.get("content-range")?.match(/\/(\d+)$/)?.[1];
      const length = Number(res.headers.get("content-length") || 0);
      job.total = rangeTotal ? Number(rangeTotal) : length ? job.received + length : job.media.data_size || job.total;
      if (!res.body) throw new Error("Download stream পাওয়া যায়নি।");
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          job.chunks.push(value);
          job.pending.push(value);
          job.pendingBytes += value.byteLength;
          job.received += value.byteLength;
          if (job.pendingBytes >= 1024 * 1024) flushChunksToIdb();
          setDownloadState({ idx: job.idx, received: job.received, total: job.total, status: "downloading" });
          const now = Date.now();
          if (now - lastMetaSaveRef.current > 500) { lastMetaSaveRef.current = now; saveDownloadMeta("downloading"); }
        }
      }
      flushChunksToIdb();
      await job.idbQueue.catch(() => {});
      const blob = new Blob(job.chunks as BlobPart[], { type: res.headers.get("content-type") || "application/octet-stream" });
      if (!(await saveVideoFromBlob(blob, job.filename))) {
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = job.filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      }
      const doneName = job.filename;
      clearDownloadMeta();
      downloadRef.current = null;
      setDownloadState(null);
      setHistory(pushHistory(SAVER_HISTORY_KEY, {
        id: crypto.randomUUID(),
        name: doneName,
        platform: detectPlatform(job.sourceUrl || url.trim()),
        status: "downloaded",
        at: Date.now(),
        originalUrl: job.sourceUrl || url.trim(),
        result: job.resultSnapshot || result || undefined,
      }));
    } catch (e) {
      flushChunksToIdb();
      if (job.cancelled) {
        clearDownloadMeta();
        downloadRef.current = null;
        setDownloadState(null);
      } else if (job.paused || (e instanceof Error && e.name === "AbortError")) {
        saveDownloadMeta("paused");
        setDownloadState({ idx: job.idx, received: job.received, total: job.total, status: "paused", message: "Paused — Resume চাপলে এখান থেকেই আবার শুরু হবে (host Range support করলে)।" });
      } else {
        // নতুন tab-এ jump নয়: এই page-এই error + Resume, পাওয়া bytes থাকে।
        saveDownloadMeta("error");
        setDownloadState({ idx: job.idx, received: job.received, total: job.total, status: "error", message: (job.received === 0 ? "Browser থেকে সরাসরি download আটকেছে (CORS/network)।" : (e instanceof Error ? e.message : "Download মাঝপথে থেমেছে।")) + " Resume চাপলে আবার চেষ্টা হবে।" });
      }
    } finally {
      if (downloadRef.current) downloadRef.current.controller = null;
      setDownloadingIdx(null);
    }
  }

  function handleMediaDownload(media: DownloaderMedia, idx: number) {
    const proxyUrl = (mode === "own" || mode === "seal") && media.format_id && isValidUrl(url.trim());
    // Same-origin proxy হলে app WebView-তেও managed download: progress
    // MB/total/% এই page-এই দেখা যায়, refresh-এ resume হয়। Direct CDN
    // link-এই শুধু native saver (CORS এড়াতে)।
    if (!proxyUrl && saveVideoFromUrl(media.url, `${result?.title || "video"}.${media.extension}`)) return;
    // APK downloads natively, so no CORS. In the browser, fetching the
    // CDN/token URL directly is blocked by CORS for most platforms, so
    // stream through our own media proxy instead: it re-resolves the
    // source link server-side, picks this format_id, and forwards the
    // bytes with Range support for pause/resume.
    const source = url.trim();
    const downloadUrl = (mode === "own" || mode === "seal") && media.format_id && isValidUrl(source)
      ? `/api/video-downloader/media?url=${encodeURIComponent(source)}&format_id=${encodeURIComponent(media.format_id)}${mode === "seal" ? "&seal=1" : ""}&filename=${encodeURIComponent(result?.title || "video")}`
      : media.url;
    void idbClearChunks();
    downloadRef.current = {
      controller: null, chunks: [], received: 0, total: media.data_size || null,
      media: { ...media, url: downloadUrl }, idx, filename: `${result?.title || "video"}.${media.extension}`,
      paused: false, cancelled: false, sourceUrl: source, resultSnapshot: result,
      pending: [], pendingBytes: 0, idbQueue: Promise.resolve(),
    };
    setDownloadState({ idx, received: 0, total: media.data_size || null, status: "downloading" });
    saveDownloadMeta("downloading");
    void runManagedDownload();
  }

  function pauseDownload() {
    const job = downloadRef.current;
    if (!job) return;
    job.paused = true;
    job.controller?.abort();
  }

  function cancelDownload() {
    const job = downloadRef.current;
    if (!job) { setDownloadState(null); return; }
    job.cancelled = true;
    job.controller?.abort();
    if (!job.controller) { clearDownloadMeta(); downloadRef.current = null; setDownloadState(null); }
  }

  // Download History-তে থাকা পুরনো একটা আইটেমে ক্লিক করলে সেই সময়ের result
  // (medias সহ) আবার কার্ডে দেখানো হয় — API আবার call না করেই, সাথে সাথে
  // আবার ডাউনলোড করা যায়। শুধু "ready" status-এর আইটেমেই result সংরক্ষিত থাকে।
  function handleHistoryItemClick(h: HistoryItem) {
    if (!h.result) return;
    setResult(h.result);
    setUrl(h.originalUrl || "");
    setErrorMsg("");
  }

  const ytId = getYouTubeId(url.trim());

  return (
    <div className="w-full min-w-0 max-w-full overflow-hidden space-y-4">
      <Card className="w-full min-w-0 max-w-full overflow-hidden">
        <CardHeader className="w-full min-w-0 max-w-full overflow-hidden">
          <div className="flex items-center justify-between gap-3">
            <CardTitle className="min-w-0 break-words">All-in-One Video Downloader</CardTitle>
            <label className="flex shrink-0 items-center gap-2 text-[12px] font-semibold text-muted-foreground">
              RapidAPI
              <button
                type="button"
                role="switch"
                aria-checked={mode === "rapidapi"}
                aria-label="RapidAPI mode"
                disabled={loading}
                onClick={() => setMode(mode === "rapidapi" ? "own" : "rapidapi")}
                className={`relative h-6 w-11 rounded-full transition-colors ${mode === "rapidapi" ? "bg-primary" : "bg-muted"}`}
              >
                <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${mode === "rapidapi" ? "left-[22px]" : "left-0.5"}`} />
              </button>
            </label>
          </div>
        </CardHeader>
        <CardContent className="w-full min-w-0 max-w-full space-y-3">
          <div className="flex w-full min-w-0 items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="text-[13px] font-bold">🦭 Seal Mode {mode === "seal" ? "ON" : "OFF"}</div>
              <div className="text-[11px] text-muted-foreground break-words">ON korle yt-dlp engine — Facebook, YouTube, Instagram, TikTok, X shoho ১,৭০০+ site er public video + audio. OFF thakle ager instant system.</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={mode === "seal"}
              aria-label="Seal Mode"
              disabled={loading}
              onClick={() => setMode(mode === "seal" ? "own" : "seal")}
              className={`relative h-7 w-12 shrink-0 rounded-full transition-colors ${mode === "seal" ? "bg-primary" : "bg-muted"}`}
            >
              <span className={`absolute top-0.5 h-6 w-6 rounded-full bg-white shadow transition-all ${mode === "seal" ? "left-[22px]" : "left-0.5"}`} />
            </button>
          </div>
          {remoteNotice && (
            <div className="text-[13px] text-warning bg-warning/10 border border-warning/20 rounded-xl px-3.5 py-2.5 break-words">{remoteNotice}</div>
          )}
          <div className="flex w-full min-w-0 max-w-full gap-2">
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleFetch()}
              placeholder="ভিডিও লিংক পেস্ট করুন..."
              className="flex-1 min-w-0"
            />
            <Button type="button" onClick={handleFetch} disabled={loading} className="shrink-0">
              {loading ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
              Fetch
            </Button>
          </div>

          {retryNotice && (
            <div className="flex items-center gap-2 text-[13px] text-muted-foreground bg-muted/40 border rounded-xl px-3.5 py-2.5">
              <Loader2 size={15} className="animate-spin shrink-0" /> {retryNotice}
            </div>
          )}
          {errorMsg && (
            <div className="flex w-full min-w-0 max-w-full items-start gap-2 overflow-hidden text-[13px] text-destructive bg-destructive/10 border border-destructive/20 rounded-xl px-3.5 py-3">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{errorMsg}</span>
            </div>
          )}

          {quota && (quota.limit !== null || quota.remaining !== null) && (
            <div className="flex w-full min-w-0 max-w-full items-center justify-between gap-2 overflow-hidden text-[12px] text-muted-foreground bg-muted/40 border rounded-xl px-3.5 py-2">
              <span className="min-w-0 truncate">
                RapidAPI quota: {quota.remaining ?? "?"} / {quota.limit ?? "?"} remaining
              </span>
              <span className="shrink-0">
                {new Date(quota.at).toLocaleTimeString()}
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      {result && (
        <Card className="w-full min-w-0 max-w-full overflow-hidden">
          <CardHeader className="w-full min-w-0 max-w-full overflow-hidden">
            <CardTitle className="w-full min-w-0 max-w-full truncate">{result.title || "Video Found"}</CardTitle>
            {result.author && <CardDescription className="min-w-0 break-words">By {result.author}</CardDescription>}
          </CardHeader>
          <CardContent className="w-full min-w-0 max-w-full overflow-hidden space-y-4">
            {result.thumbnail && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={result.thumbnail}
                alt="Thumbnail"
                className="block w-full max-w-full rounded-xl border border-border max-h-[260px] object-cover"
              />
            )}

            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="secondary"
                onClick={() => void navigator.clipboard?.writeText(result.title || "")}>
                Copy Title
              </Button>
              {result.thumbnail && (
                <Button type="button" size="sm" variant="secondary"
                  onClick={() => forceDownload(result.thumbnail as string, `${result.title || "thumbnail"}.jpg`)}>
                  <Download size={14} /> Thumbnail
                </Button>
              )}
              {typeof result.duration === "number" && result.duration > 0 && (
                <span className="text-xs text-muted-foreground self-center">
                  Duration: {Math.floor(result.duration / 60)}:{String(Math.floor(result.duration % 60)).padStart(2, "0")}
                </span>
              )}
            </div>
            {(() => {
              // Resolver file URLs ignore Range and the first format is the
              // largest, so direct preview never starts on phones. YouTube
              // previews use the embed player (instant play); other platforms
              // stream a <=480p format through our inline media proxy.
              const videos = (result.medias || []).filter((m) => m.type === "video");
              const heightOf = (m: DownloaderMedia) => {
                const n = Number((m.format_id || "").match(/(\d{3,4})/)?.[1] || (m.quality || "").match(/(\d{3,4})/)?.[1] || 0);
                return n;
              };
              const preview = videos.filter((m) => heightOf(m) > 0 && heightOf(m) <= 480)
                .sort((a, b) => heightOf(b) - heightOf(a))[0] || videos[videos.length - 1];
              const source = url.trim();
              const previewSrc = preview?.format_id && isValidUrl(source)
                ? `/api/video-downloader/media?url=${encodeURIComponent(source)}&format_id=${encodeURIComponent(preview.format_id)}${mode === "seal" ? "&seal=1" : ""}&inline=1`
                : preview?.url;
              const audioPreview = result.medias?.find((m) => m.type === "audio");
              return (
                <>
                  {ytId ? (
                    <iframe
                      src={`https://www.youtube.com/embed/${ytId}`}
                      title={result.title || "YouTube preview"}
                      allow="accelerometer; autoplay; encrypted-media; picture-in-picture"
                      allowFullScreen
                      className="block w-full max-w-full aspect-video rounded-xl border border-border bg-black"
                    />
                  ) : preview && (
                    <video controls playsInline preload="metadata" src={previewSrc}
                      className="block w-full max-w-full rounded-xl border border-border max-h-[320px] bg-black" />
                  )}
                  {audioPreview && (
                    <audio controls preload="metadata" src={audioPreview.url} className="w-full" />
                  )}
                </>
              );
            })()}

            {result.images && result.images.length > 0 && (
              <div className="space-y-2">
                <div className="text-[13px] font-semibold">Images ({result.images.length})</div>
                <div className="grid grid-cols-3 gap-2">
                  {result.images.map((img, i) => (
                    <div key={i} className="space-y-1">
                      <label className="flex items-center gap-1.5 text-xs font-semibold">
                        <input type="checkbox" checked={selectedImages.has(i)}
                          onChange={() => setSelectedImages((prev) => {
                            const next = new Set(prev);
                            if (next.has(i)) next.delete(i); else next.add(i);
                            return next;
                          })} />
                        Image {i + 1}
                      </label>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={img} alt={`Image ${i + 1}`} className="block w-full rounded-lg border border-border aspect-square object-cover" />
                      <Button type="button" size="sm" variant="secondary" className="w-full"
                        onClick={() => forceDownload(img, `${result.title || "image"}_img${i + 1}.jpg`)}>
                        <Download size={14} /> {i + 1}
                      </Button>
                    </div>
                  ))}
                </div>
                <Button type="button" size="sm" className="w-full" disabled={selectedImages.size === 0}
                  onClick={() => result.images?.forEach((img, i) => {
                    if (selectedImages.has(i)) void forceDownload(img, `${result.title || "image"}_img${i + 1}.jpg`);
                  })}>
                  <Download size={14} /> Download Selected ({selectedImages.size})
                </Button>
              </div>
            )}

            {ytId && (
              <div className="flex w-full min-w-0 max-w-full gap-2">
                <select
                  value={thumbQuality}
                  onChange={(e) => setThumbQuality(e.target.value)}
                  className="flex-1 min-w-0 h-9 rounded-lg border border-border bg-background text-[13px] px-2.5"
                >
                  <option value="maxresdefault">Maximum Quality</option>
                  <option value="sddefault">Standard Quality</option>
                  <option value="hqdefault">High Quality</option>
                  <option value="mqdefault">Medium Quality</option>
                  <option value="default">Default Quality</option>
                </select>
                <Button
                  type="button"
                  variant="secondary"
                  className="shrink-0"
                  onClick={() =>
                    forceDownload(
                      `https://img.youtube.com/vi/${ytId}/${thumbQuality}.jpg`,
                      `youtube_thumbnail_${ytId}.jpg`
                    )
                  }
                >
                  থাম্বনেইল
                </Button>
              </div>
            )}

            <div className="w-full min-w-0 max-w-full overflow-hidden space-y-2">
              {result.download_supported === false ? (
                <div className="w-full min-w-0 max-w-full overflow-hidden break-words text-[13px] text-warning bg-warning/10 border border-warning/20 rounded-xl px-3.5 py-3">
                  {result.notice || "এই ভিডিওটি এই mode-এ ডাউনলোড করা যাবে না।"}
                </div>
              ) : result.medias && result.medias.length > 0 ? (
                result.medias.map((media, idx) => (
                  <React.Fragment key={idx}>
                  <div
                    className="flex w-full min-w-0 max-w-full items-center justify-between gap-2.5 overflow-hidden border border-border rounded-xl px-3.5 py-2.5"
                  >
                    <div className="min-w-0 flex-1 overflow-hidden">
                      <div className="text-[13px] font-semibold truncate">{formatQuality(media.quality)}</div>
                      <div className="text-xs text-muted-foreground truncate">
                        {media.type.toUpperCase()} • {media.extension.toUpperCase()} • {formatFileSize(media.data_size)}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      className="shrink-0"
                      onClick={() => handleMediaDownload(media, idx)}
                      disabled={downloadingIdx !== null || downloadState?.status === "paused"}
                    >
                      {downloadingIdx === idx ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        <Download size={14} />
                      )}
                      Download
                    </Button>
                  </div>
                  {downloadState?.idx === idx && (
                    <div className="border border-border rounded-xl px-3.5 py-3 space-y-2">
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>{(downloadState.received / 1048576).toFixed(2)} MB{downloadState.total ? ` / ${(downloadState.total / 1048576).toFixed(2)} MB` : " / মোট size জানা নেই"}</span>
                        <span>{downloadState.total ? `${Math.min(100, Math.round((downloadState.received / downloadState.total) * 100))}%` : downloadState.status}</span>
                      </div>
                      <div className="h-2 rounded-full bg-muted overflow-hidden">
                        <div className="h-full bg-primary transition-all" style={{ width: downloadState.total ? `${Math.min(100, (downloadState.received / downloadState.total) * 100)}%` : "15%" }} />
                      </div>
                      {downloadState.message && <p className="text-xs text-muted-foreground break-words">{downloadState.message}</p>}
                      <div className="flex flex-wrap gap-2">
                        {downloadState.status === "downloading" && (
                          <Button type="button" size="sm" variant="secondary" onClick={pauseDownload}><Pause size={14} /> Pause</Button>
                        )}
                        {(downloadState.status === "paused" || downloadState.status === "error") && downloadRef.current && (
                          <Button type="button" size="sm" variant="secondary" onClick={() => void runManagedDownload()}><Play size={14} /> Resume</Button>
                        )}
                        {downloadState.status === "error" && !downloadRef.current && (
                          <Button type="button" size="sm" variant="secondary" onClick={() => handleMediaDownload(media, idx)}><RotateCcw size={14} /> আবার চেষ্টা</Button>
                        )}
                        <Button type="button" size="sm" variant="ghost" onClick={cancelDownload}><X size={14} /> Cancel</Button>
                      </div>
                    </div>
                  )}
                  </React.Fragment>
                ))
              ) : (
                <p className="text-[13px] text-muted-foreground text-center py-3">
                  এই লিংকের জন্য কোনো ডাউনলোড অপশন পাওয়া যায়নি।
                </p>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      <Card className="w-full min-w-0 max-w-full overflow-hidden">
        <CardHeader className="flex-row w-full min-w-0 max-w-full items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <History size={16} className="text-muted-foreground" />
            <CardTitle>Download History</CardTitle>
          </div>
          {history.length > 0 && (
            <Button type="button" variant="ghost" size="sm" onClick={clearHistory}>
              <Trash2 size={14} /> মুছুন
            </Button>
          )}
        </CardHeader>
        <CardContent className="w-full min-w-0 max-w-full overflow-hidden space-y-3">
          <div className="flex flex-wrap gap-1.5">
            {(["all", "videos", "pictures", "audios"] as const).map((f) => (
              <Button key={f} type="button" size="sm"
                variant={historyFilter === f ? "default" : "secondary"}
                onClick={() => setHistoryFilter(f)}>
                {f === "all" ? "All" : f === "videos" ? "Videos" : f === "pictures" ? "Pictures" : "Audios"}
              </Button>
            ))}
          </div>
          {history.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">এখনো কোনো ভিডিও ফেচ করা হয়নি।</p>
          ) : (
            <ul className="space-y-2">
              {history.filter((h) => {
                if (historyFilter === "all") return true;
                if (historyFilter === "pictures") return (h.result?.images?.length || 0) > 0;
                if (historyFilter === "audios") return (h.result?.medias || []).some((m) => m.type === "audio");
                return (h.result?.medias || []).some((m) => m.type === "video");
              }).map((h) => {
                const meta = PLATFORM_META[h.platform];
                const Icon = meta.icon;
                const clickable = !!h.result;
                return (
                  <li key={h.id}>
                    <button
                      type="button"
                      disabled={!clickable}
                      onClick={() => handleHistoryItemClick(h)}
                      className={`flex w-full min-w-0 max-w-full items-center gap-2.5 overflow-hidden text-[13px] border-b border-border-soft last:border-0 pb-2 last:pb-0 text-left ${
                        clickable ? "cursor-pointer hover:bg-muted/40 rounded-lg -mx-1 px-1" : "cursor-default"
                      }`}
                    >
                      <Icon size={14} className="text-muted-foreground shrink-0" />
                      <span className="block min-w-0 flex-1 truncate">{h.name}</span>
                      <span
                        className={`text-xs font-semibold shrink-0 ${
                          h.status === "error" ? "text-destructive" : "text-success"
                        }`}
                      >
                        {h.status === "error" ? "Failed" : "Fetched"}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/* ----------------------------------------------------------------------
 * Tab 2: Clip Maker (Mediabunny, browser-side trim)
 * ------------------------------------------------------------------- */

function toSeconds(hms: string): number | null {
  const m = hms.trim().match(/^(\d{1,2}):([0-5]\d):([0-5]\d)$/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function toHMS(totalSeconds: number) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return [h, m, sec].map((v) => String(v).padStart(2, "0")).join(":");
}

const MAX_CLIP_SOURCE_MB = 300; // soft warning threshold for in-browser processing

/* ----------------------------------------------------------------------
 * Downloads tab: completed downloads accumulate here (APK Downloads tab)
 * ------------------------------------------------------------------- */

function DownloadsTab() {
  const [items, setItems] = React.useState<HistoryItem[]>([]);
  const [openId, setOpenId] = React.useState<string | null>(null);
  React.useEffect(() => { setItems(loadHistory(SAVER_HISTORY_KEY)); }, []);
  const downloaded = items.filter((h) => h.status === "downloaded" || h.status === "ready");
  function clearAll() {
    window.localStorage.removeItem(SAVER_HISTORY_KEY);
    setItems([]);
    setOpenId(null);
  }
  function deleteItem(id: string) {
    const next = items.filter((h) => h.id !== id);
    window.localStorage.setItem(SAVER_HISTORY_KEY, JSON.stringify(next));
    setItems(next);
    if (openId === id) setOpenId(null);
  }
  function openUrl(h: HistoryItem): string | null {
    // Downloaded file browser e save thake na, tai proxy diye abar stream
    // kore open/play kora hoy (fresh token, APK library-r moto open).
    const media = h.result?.medias?.find((m) => m.type === "video") || h.result?.medias?.[0];
    if (h.originalUrl && media?.format_id) {
      return `/api/video-downloader/media?url=${encodeURIComponent(h.originalUrl)}&format_id=${encodeURIComponent(media.format_id)}&filename=${encodeURIComponent(h.result?.title || "video")}`;
    }
    return media?.url || h.originalUrl || null;
  }
  return (
    <Card className="w-full min-w-0 max-w-full overflow-hidden">
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <CardTitle>Downloads</CardTitle>
          {downloaded.length > 0 && (
            <button type="button" onClick={clearAll} className="text-[12px] font-semibold text-muted-foreground hover:text-foreground">Clear</button>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-2">
        {downloaded.length === 0 && (
          <p className="text-[13px] text-muted-foreground">এখনো কোনো download হয়নি। Video Saver থেকে download করলে এখানে জমা থাকবে।</p>
        )}
        {downloaded.map((h) => (
          <div key={h.id} className="flex items-center gap-3 border border-border rounded-xl px-3 py-2.5">
            {h.result?.thumbnail ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={h.result.thumbnail} alt="" className="h-11 w-16 shrink-0 rounded-lg object-cover" />
            ) : (
              <FileVideo size={20} className="shrink-0 text-muted-foreground" />
            )}
            <div className="flex-1 min-w-0">
              <p className="truncate text-[13px] font-semibold">{h.name}</p>
              <p className="text-[11px] text-muted-foreground">
                {PLATFORM_META[h.platform]?.label || h.platform} · {new Date(h.at).toLocaleString()} · {h.status === "downloaded" ? "Downloaded" : "Ready"}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" size="sm" variant="secondary" onClick={() => setOpenId(openId === h.id ? null : h.id)}>
                {openId === h.id ? "Bondho" : "Open"}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => deleteItem(h.id)} aria-label="Delete">
                <Trash2 size={15} className="text-destructive" />
              </Button>
            </div>
          </div>
        ))}
        {downloaded.filter((h) => h.id === openId).map((h) => {
          const src = openUrl(h);
          return src ? (
            <div key={`open-${h.id}`} className="space-y-2">
              <video src={src} controls autoPlay className="w-full rounded-xl border border-border bg-black max-h-[360px]" />
              <a href={src} download className="inline-block text-[12px] font-semibold text-primary hover:underline">Abar download korun</a>
            </div>
          ) : null;
        })}
      </CardContent>
    </Card>
  );
}

function CutterTab() {
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const conversionRef = React.useRef<Conversion | null>(null);

  const [sourceUrl, setSourceUrl] = React.useState<string | null>(null);
  const [sourceFile, setSourceFile] = React.useState<File | null>(null);
  const [remoteUrl, setRemoteUrl] = React.useState("");
  const [duration, setDuration] = React.useState(0);
  const [start, setStart] = React.useState("00:00:00");
  const [end, setEnd] = React.useState("00:00:00");
  const [cutMode, setCutMode] = React.useState<"smart" | "fast" | "compatible">("smart");

  const [loadingCore, setLoadingCore] = React.useState(false);
  const [processing, setProcessing] = React.useState(false);
  const [progress, setProgress] = React.useState(0);
  const cancelRequestedRef = React.useRef(false);
  const [loadingRemote, setLoadingRemote] = React.useState(false);
  const lastLoadedRemoteUrl = React.useRef<string | null>(null);
  const [resultUrl, setResultUrl] = React.useState<string | null>(null);
  const [resultBlob, setResultBlob] = React.useState<Blob | null>(null);
  const [errorMsg, setErrorMsg] = React.useState("");
  const [diagnosticDetails, setDiagnosticDetails] = React.useState("");
  const [successDiagnostics, setSuccessDiagnostics] = React.useState("");
  const [sizeWarning, setSizeWarning] = React.useState("");
  const [instantCutState, setInstantCutState] = React.useState("");
  const [history, setHistory] = React.useState<HistoryItem[]>([]);

  React.useEffect(() => {
    setHistory(loadHistory(CLIP_HISTORY_KEY));
    // Warm the Render backend like Video Saver does on open.
    fetch("/api/video-downloader").catch(() => {});
  }, []);

  // Prefetch like Video Saver: as soon as a valid link is pasted, warm the
  // resolver/media proxy in the background so Load feels instant.
  React.useEffect(() => {
    const trimmed = remoteUrl.trim();
    if (!isValidUrl(trimmed)) return;
    const timer = setTimeout(() => {
      fetch(`/api/video-downloader/media?url=${encodeURIComponent(trimmed)}`, {
        headers: { Range: "bytes=0-1023" },
      }).then((r) => r.body?.cancel()).catch(() => {});
    }, 700);
    return () => clearTimeout(timer);
  }, [remoteUrl]);

  function resetForNewSource() {
    setDuration(0);
    setStart("00:00:00");
    setEnd("00:00:00");
    setResultUrl(null);
    setResultBlob(null);
    setErrorMsg("");
    setDiagnosticDetails("");
    setSuccessDiagnostics("");
    setProgress(0);
  }

  function handleFile(file: File) {
    if (file.size > MAX_CLIP_SOURCE_MB * 1024 * 1024) {
      setSizeWarning(
        `ফাইলটি ${(file.size / 1024 / 1024).toFixed(0)}MB — বড় ফাইল ব্রাউজারে প্রসেস করলে মেমরি কম থাকা ডিভাইসে (বিশেষত মোবাইলে) ক্র্যাশ করতে পারে। সম্ভব হলে ছোট অংশ ব্যবহার করুন।`
      );
    } else {
      setSizeWarning("");
    }
    setSourceFile(file);
    setRemoteUrl("");
    lastLoadedRemoteUrl.current = null;
    const url = URL.createObjectURL(file);
    setSourceUrl(url);
    resetForNewSource();
  }

  async function handleLoadRemote() {
    if (loadingRemote) return; // ignore repeat clicks while a load is already in flight
    if (!isValidUrl(remoteUrl)) {
      setErrorMsg("সঠিক ভিডিও URL দিন।");
      return;
    }
    const trimmedUrl = remoteUrl.trim();
    // Same link already loaded — don't re-trigger (avoids accidental duplicate API calls).
    if (lastLoadedRemoteUrl.current === trimmedUrl && sourceUrl) return;
    const platform = detectPlatform(trimmedUrl);
    if (!["direct", "facebook", "youtube", "instagram", "tiktok", "terabox", "threads", "likee", "twitter", "pinterest"].includes(platform)) {
      setErrorMsg("এই লিংকটি supported নয়। Facebook, YouTube, Instagram, TikTok অথবা direct MP4 URL দিন।");
      return;
    }
    setLoadingRemote(true);
    setErrorMsg("");
    setSourceFile(null);
    resetForNewSource();
    lastLoadedRemoteUrl.current = trimmedUrl;
    setSourceUrl(platform === "direct"
      ? trimmedUrl
      : `/api/video-downloader/media?url=${encodeURIComponent(trimmedUrl)}`);
    setLoadingRemote(false);
  }

  function onLoadedMetadata() {
    const v = videoRef.current;
    if (!v) return;
    const d = v.duration || 0;
    setDuration(d);
    setStart("00:00:00");
    setEnd(toHMS(d));
  }

  async function handleCutAndSave() {
    setErrorMsg("");
    setResultUrl(null);
    setResultBlob(null);
    const startSec = toSeconds(start);
    const endSec = toSeconds(end);
    if (startSec === null || endSec === null) {
      setErrorMsg("সময় অবশ্যই HH:MM:SS ফরম্যাটে দিতে হবে।");
      return;
    }
    if (endSec <= startSec) {
      setErrorMsg("End time অবশ্যই Start time-এর পরে হতে হবে।");
      return;
    }
    if (duration && endSec > Math.ceil(duration)) {
      setErrorMsg("End time ভিডিওর দৈর্ঘ্যের বেশি হতে পারবে না।");
      return;
    }
    if (!sourceUrl) {
      setErrorMsg("আগে একটি ভিডিও আপলোড বা লোড করুন।");
      return;
    }

    cancelRequestedRef.current = false;
    setProcessing(true);
    setLoadingCore(true);
    setProgress(0);
    setDiagnosticDetails("");
    setSuccessDiagnostics("");
    const processingStartedAt = performance.now();
    const collectNetworkDiagnostics = () => {
      const entries = performance.getEntriesByType("resource")
        .filter((entry) =>
          entry.name.includes("/api/video-downloader/media?") &&
          entry.startTime >= processingStartedAt
        ) as (PerformanceResourceTiming & { responseStatus?: number })[];
      const responseStatuses = entries
        .map((entry) => entry.responseStatus)
        .filter((status): status is number => typeof status === "number" && status > 0);
      const transferredBytes = entries.reduce(
        (total, entry) => total + (entry.encodedBodySize || entry.transferSize || 0),
        0
      );
      const partialResponses = responseStatuses.filter((status) => status === 206).length;
      const fullResponses = responseStatuses.filter((status) => status === 200).length;
      return {
        requests: entries.length,
        statuses: responseStatuses,
        partialResponses,
        fullResponses,
        transferredBytes,
      };
    };
    let currentStage = "Source video fetch";
    let sourceBlob: Blob | null = sourceFile;
    let conversion: Conversion | null = null;

    try {
      if (sourceFile && sourceFile.size === 0) {
        throw new Error("Selected source file is empty (0 bytes).");
      }
      if (cancelRequestedRef.current) return;

      currentStage = "Mediabunny range-aware input initialization";
      const mediaSource = sourceFile
        ? new BlobSource(sourceFile)
        : new UrlSource(sourceUrl, { maxCacheSize: 32 * 1024 * 1024, parallelism: 2 });
      const input = new MediaInput({
        formats: ALL_FORMATS,
        source: mediaSource,
      });
      const output = new Output({
        format: new Mp4OutputFormat({ fastStart: "in-memory" }),
        target: new BufferTarget(),
      });

      currentStage = "Mediabunny conversion setup / codec capability";
      conversion = await Conversion.init({
        input,
        output,
        tracks: "primary",
        trim: { start: startSec, end: endSec },
        ...(cutMode === "compatible" ? {
          video: { codec: "avc" as const, quality: new Quality("medium") },
          audio: { codec: "aac" as const, quality: new Quality("medium") },
          copy: false as const,
        } : cutMode === "fast" ? {
          copy: { mode: "forced" as const, boundaryPolicy: "expand" as const },
        } : {
          // Prefer packet-copy only when it can honor the requested boundaries;
          // otherwise Mediabunny automatically transcodes the selected trim.
          copy: { mode: "preferred" as const, boundaryPolicy: "shrink" as const, boundaryTolerance: 0 },
        }),
      });
      conversionRef.current = conversion;
      setLoadingCore(false);

      if (!conversion.isValid) {
        const discarded = conversion.discardedTracks.map((item) => item.reason).join(", ");
        throw new Error(`No valid output track configuration. Discarded tracks: ${discarded || "unknown"}`);
      }
      if (cancelRequestedRef.current) {
        await conversion.cancel();
        return;
      }

      currentStage = "Video decode / audio decode / MP4 encode";
      conversion.onProgress = (value) => {
        setProgress(Math.min(99, Math.max(0, Math.round(value * 100))));
      };
      await conversion.execute();
      if (cancelRequestedRef.current) return;

      currentStage = "Reading completed MP4 output";
      const buffer = output.target.buffer;
      if (!buffer || buffer.byteLength === 0) {
        throw new Error("Mediabunny completed without producing an MP4 buffer.");
      }

      currentStage = "Creating downloadable MP4";
      const blob = new Blob([buffer], { type: "video/mp4" });
      const url = URL.createObjectURL(blob);
      setResultUrl(url);
      setResultBlob(blob);
      setProgress(100);

      const network = collectNetworkDiagnostics();
      const elapsedSeconds = ((performance.now() - processingStartedAt) / 1000).toFixed(1);
      const networkStatus = sourceFile
        ? "Local file: no source network download"
        : network.statuses.length === 0
          ? "HTTP response status unavailable in this browser"
          : network.fullResponses > 0
            ? `Full response (HTTP 200): ${network.fullResponses}; partial range (HTTP 206): ${network.partialResponses}`
            : `Partial range responses (HTTP 206): ${network.partialResponses}`;
      const networkBytes = network.transferredBytes > 0
        ? `${(network.transferredBytes / 1024 / 1024).toFixed(2)} MB (browser resource timing estimate)`
        : "Not exposed by browser resource timing";
      setSuccessDiagnostics([
        "Clip processing completed",
        `Selected range: ${start} - ${end}`,
        `Requested clip duration: ${(endSec - startSec).toFixed(2)} seconds`,
        `Cut mode: ${cutMode}`,
        `Processing time: ${elapsedSeconds} seconds`,
        `Output size: ${(blob.size / 1024 / 1024).toFixed(2)} MB (${blob.size} bytes)`,
        `Source requests observed: ${sourceFile ? 0 : network.requests}`,
        `Range status: ${networkStatus}`,
        `Estimated source bytes transferred: ${networkBytes}`,
        sourceFile ? `Uploaded source size: ${sourceFile.size} bytes` : "Remote source: proxied through video media endpoint",
        "Note: browser timing is an estimate; unavailable status/size is not proof that only the selected bytes were fetched."
      ].join("\n"));

      const clipName = `clip-${start.replace(/:/g, "")}-${end.replace(/:/g, "")}.mp4`;
      const h = pushHistory(CLIP_HISTORY_KEY, {
        id: crypto.randomUUID(),
        name: clipName,
        platform: "direct",
        status: "ready",
        at: Date.now(),
      });
      setHistory(h);
    } catch (e) {
      if (!cancelRequestedRef.current) {
        const errorText =
          e instanceof Error ? `${e.name}: ${e.message}` :
          typeof e === "string" ? e :
          (() => { try { return JSON.stringify(e); } catch { return String(e); } })();
        const details = [
          `Failed stage: ${currentStage}`,
          `Error: ${errorText || "Unknown error"}`,
          e instanceof Error && e.stack ? `Stack: ${e.stack}` : "",
          `Engine: Mediabunny (WebCodecs)`,
          `Source: ${sourceFile ? "uploaded file" : "remote video URL"}`,
          `Source MIME: ${sourceBlob?.type || (sourceFile ? "unknown" : "remote URL (range-aware source)")}`,
          `Source size: ${sourceBlob ? sourceBlob.size + " bytes" : "not fully downloaded; UrlSource cache capped at 32 MiB"}`,
          `Cut mode: ${cutMode}`,
          `Selected clip: ${start} - ${end}`,
          `Processing time before failure: ${((performance.now() - processingStartedAt) / 1000).toFixed(1)} seconds`,
          `Network diagnostics: ${JSON.stringify(collectNetworkDiagnostics())}`,
          `Browser: ${navigator.userAgent}`,
        ].filter(Boolean).join("\n");
        setDiagnosticDetails(details);
        setErrorMsg(`ক্লিপ তৈরি করা যায়নি। ব্যর্থ ধাপ: ${currentStage}। বিস্তারিত নিচে দেখুন।`);
      }
    } finally {
      conversionRef.current = null;
      setLoadingCore(false);
      setProcessing(false);
    }
  }

  function handleCancel() {
    cancelRequestedRef.current = true;
    setProgress(0);
    void conversionRef.current?.cancel().catch(() => {
      // The conversion may already have completed or been canceled.
    });
    setErrorMsg("প্রসেসিং বাতিল করা হয়েছে।");
  }

  function clearHistory() {
    window.localStorage.removeItem(CLIP_HISTORY_KEY);
    setHistory([]);
  }

  function seekPreview(seconds: number) {
    if (videoRef.current) videoRef.current.currentTime = Math.max(0, Math.min(seconds, duration || seconds));
  }
  function setStartSmooth(seconds: number) {
    const endSec = toSeconds(end) ?? duration;
    const clamped = Math.max(0, Math.min(seconds, Math.max(0, endSec - 0.5)));
    setStart(toHMS(clamped));
    seekPreview(clamped);
  }
  function setEndSmooth(seconds: number) {
    const startSec = toSeconds(start) ?? 0;
    const clamped = Math.min(duration || seconds, Math.max(seconds, startSec + 0.5));
    setEnd(toHMS(clamped));
    seekPreview(clamped);
  }
  function playSegment() {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = toSeconds(start) ?? 0;
    void v.play();
    const endSec = toSeconds(end) ?? duration;
    const stop = () => {
      if (v.currentTime >= endSec) { v.pause(); v.removeEventListener("timeupdate", stop); }
    };
    v.addEventListener("timeupdate", stop);
  }

  const startPct = duration ? (Math.min(toSeconds(start) ?? 0, duration) / duration) * 100 : 0;
  const endPct = duration ? (Math.min(toSeconds(end) ?? duration, duration) / duration) * 100 : 100;
  const clipSeconds = (toSeconds(end) ?? 0) - (toSeconds(start) ?? 0);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>ভিডিও লোড করুন</CardTitle>
          <CardDescription>Facebook/YouTube/Instagram/TikTok/direct video link দিন</CardDescription>
        </CardHeader>
        <CardContent className="w-full min-w-0 max-w-full space-y-3">
          <div className="flex gap-2">
            <Input
              value={remoteUrl}
              onChange={(e) => setRemoteUrl(e.target.value)}
              placeholder="Facebook / YouTube / MP4 ভিডিও লিংক..."
              className="flex-1 min-w-0"
            />
            <Button type="button" variant="secondary" onClick={handleLoadRemote} disabled={loadingRemote} className="shrink-0">
              {loadingRemote ? "লোড হচ্ছে..." : "লোড করুন"}
            </Button>
          </div>

          {sizeWarning && (
            <div className="flex items-start gap-2 text-[13px] text-warning bg-warning/10 border border-warning/20 rounded-xl px-3.5 py-3">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <span>{sizeWarning}</span>
            </div>
          )}
        </CardContent>
      </Card>

      {sourceUrl && (
        <Card>
          <CardHeader>
            <CardTitle>প্রিভিউ ও টাইমলাইন</CardTitle>
            {duration > 0 && <CardDescription>মোট দৈর্ঘ্য: {toHMS(duration)}</CardDescription>}
          </CardHeader>
          <CardContent className="space-y-4">
            <video
              ref={videoRef}
              src={sourceUrl}
              controls
              onLoadedMetadata={onLoadedMetadata}
              className="w-full rounded-xl border border-border bg-black max-h-[320px]"
            />

            {duration > 0 && (
              <div>
                <div className="relative h-2 rounded-full bg-muted mb-3">
                  <div
                    className="absolute h-2 rounded-full bg-primary"
                    style={{ left: `${startPct}%`, width: `${Math.max(0, endPct - startPct)}%` }}
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label>Start Time (HH:MM:SS)</Label>
                    <Input value={start} onChange={(e) => setStart(e.target.value)} placeholder="00:05:00" />
                    <input
                      type="range"
                      min={0}
                      max={duration}
                      step={0.1}
                      value={toSeconds(start) ?? 0}
                      onChange={(e) => setStartSmooth(Number(e.target.value))}
                      className="w-full mt-2 accent-primary"
                    />
                    <div className="flex gap-1.5 mt-1.5">
                      <Button type="button" size="sm" variant="secondary" onClick={() => setStartSmooth((toSeconds(start) ?? 0) - 5)}>-5s</Button>
                      <Button type="button" size="sm" variant="secondary" onClick={() => setStartSmooth(videoRef.current?.currentTime ?? 0)}>এখনকার সময়</Button>
                      <Button type="button" size="sm" variant="secondary" onClick={() => setStartSmooth((toSeconds(start) ?? 0) + 5)}>+5s</Button>
                    </div>
                  </div>
                  <div>
                    <Label>End Time (HH:MM:SS)</Label>
                    <Input value={end} onChange={(e) => setEnd(e.target.value)} placeholder="00:10:00" />
                    <input
                      type="range"
                      min={0}
                      max={duration}
                      step={0.1}
                      value={toSeconds(end) ?? duration}
                      onChange={(e) => setEndSmooth(Number(e.target.value))}
                      className="w-full mt-2 accent-primary"
                    />
                    <div className="flex gap-1.5 mt-1.5">
                      <Button type="button" size="sm" variant="secondary" onClick={() => setEndSmooth((toSeconds(end) ?? duration) - 5)}>-5s</Button>
                      <Button type="button" size="sm" variant="secondary" onClick={() => setEndSmooth(videoRef.current?.currentTime ?? duration)}>এখনকার সময়</Button>
                      <Button type="button" size="sm" variant="secondary" onClick={() => setEndSmooth((toSeconds(end) ?? duration) + 5)}>+5s</Button>
                    </div>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 mt-2">
                  <p className="text-[13px] text-muted-foreground">
                    সিলেক্টেড ক্লিপ দৈর্ঘ্য: <span className="font-semibold text-foreground">{clipSeconds > 0 ? toHMS(clipSeconds) : "00:00:00"}</span>
                  </p>
                  <Button type="button" size="sm" variant="secondary" onClick={playSegment}>
                    <PlayCircle size={15} /> সিলেক্টেড অংশ দেখুন
                  </Button>
                </div>
              </div>
            )}

            <div className="space-y-2 rounded-xl border border-border p-3">
              <Label>কাটার পদ্ধতি</Label>
              <select value={cutMode} onChange={(e) => setCutMode(e.target.value as "smart" | "fast" | "compatible")} disabled={processing} className="w-full h-10 rounded-lg border border-border bg-background px-3 text-[13px]">
                <option value="smart">Smart Cut — recommended (copy possible হলে, না হলে encode)</option>
                <option value="fast">Fast Cut — stream copy, keyframe অনুযায়ী কাটতে পারে</option>
                <option value="compatible">Compatible Cut — selected অংশ re-encode</option>
              </select>
              <p className="text-xs text-muted-foreground">Remote video-তে range request ও সর্বোচ্চ 32 MiB source cache ব্যবহার হবে। Fast Cut-এ keyframe-এর কারণে start/end সামান্য বদলাতে পারে।</p>
            </div>

            {!processing ? (
              <div className="space-y-2">
                <Button type="button" className="w-full" disabled={!remoteUrl.trim() || instantCutState === "loading"}
                  onClick={async () => {
                    const startSec = toSeconds(start) ?? 0;
                    const endSec = toSeconds(end) ?? duration;
                    setInstantCutState("loading");
                    setErrorMsg("");
                    try {
                      const res = await fetch(`/api/video-downloader/clip?url=${encodeURIComponent(remoteUrl.trim())}&start=${startSec}&end=${endSec}`);
                      if (!res.ok) {
                        const data = await res.json().catch(() => ({}));
                        throw new Error(data.detail || data.message || `Clip server HTTP ${res.status}`);
                      }
                      const blob = await res.blob();
                      if (!blob.size) throw new Error("Clip file empty esheche, abar try korun.");
                      const blobUrl = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = blobUrl;
                      a.download = `clip-${start.replace(/:/g, "")}-${end.replace(/:/g, "")}.mp4`;
                      document.body.appendChild(a);
                      a.click();
                      document.body.removeChild(a);
                      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
                      setInstantCutState("done");
                    } catch (e) {
                      setInstantCutState("");
                      setErrorMsg("Instant cut hoy nai — " + (e instanceof Error ? e.message : "unknown error"));
                    }
                  }}>
                  {instantCutState === "loading" ? <Loader2 size={16} className="animate-spin" /> : <Scissors size={16} />}
                  {instantCutState === "loading" ? "Cut hocche..." : instantCutState === "done" ? "Instant Cut hoye geche — abar cut korun" : "Instant Cut & Download"}
                </Button>
                <Button type="button" variant="secondary" className="w-full" onClick={handleCutAndSave} disabled={!duration}>
                  <Scissors size={16} /> Cut &amp; Save (browser)
                </Button>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="h-2.5 rounded-full bg-muted overflow-hidden">
                  <div className="h-full bg-primary transition-all" style={{ width: `${progress}%` }} />
                </div>
                <div className="flex items-center justify-between text-[13px] text-muted-foreground">
                  <span className="flex items-center gap-1.5">
                    <Loader2 size={14} className="animate-spin" />
                    {loadingCore ? "Mediabunny প্রস্তুত হচ্ছে..." : `প্রসেস হচ্ছে... ${progress}%`}
                  </span>
                  <Button type="button" variant="ghost" size="sm" onClick={handleCancel}>
                    বাতিল করুন
                  </Button>
                </div>
              </div>
            )}

            {successDiagnostics && (
              <div className="space-y-2 text-[13px] bg-muted/50 border border-border rounded-xl px-3.5 py-3">
                <div className="flex items-center gap-2 font-semibold text-foreground">
                  <CheckCircle2 size={16} className="text-success" />
                  Clip Diagnostics
                </div>
                <pre className="whitespace-pre-wrap break-words rounded-lg bg-background/70 p-2 text-[11px] text-foreground">{successDiagnostics}</pre>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => { void navigator.clipboard?.writeText(successDiagnostics); }}
                >
                  Diagnostics কপি করুন
                </Button>
              </div>
            )}

            {errorMsg && (
              <div className="space-y-2 text-[13px] text-destructive bg-destructive/10 border border-destructive/20 rounded-xl px-3.5 py-3">
                <div className="flex items-start gap-2">
                  <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
                {diagnosticDetails && (
                  <div className="space-y-2">
                    <pre className="whitespace-pre-wrap break-words rounded-lg bg-background/70 p-2 text-[11px] text-foreground">{diagnosticDetails}</pre>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        void navigator.clipboard?.writeText(diagnosticDetails);
                      }}
                    >
                      Error details কপি করুন
                    </Button>
                  </div>
                )}
              </div>
            )}

            {resultUrl && (
              <div className="space-y-2">
                <video src={resultUrl} controls className="w-full rounded-xl border border-border bg-black max-h-[260px]" />
                <Button
                  type="button"
                  variant="secondary"
                  className="w-full"
                  onClick={async () => {
                    const fileName = `clip-${start.replace(/:/g, "")}-${end.replace(/:/g, "")}.mp4`;
                    const savedNatively = resultBlob ? await saveVideoFromBlob(resultBlob, fileName) : false;
                    if (!savedNatively) {
                      const a = document.createElement("a");
                      a.href = resultUrl;
                      a.download = fileName;
                      a.click();
                    }
                  }}
                >
                  <Download size={16} /> ক্লিপ ডাউনলোড করুন
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="flex-row min-w-0 items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <History size={16} className="text-muted-foreground" />
            <CardTitle>Clip History</CardTitle>
          </div>
          {history.length > 0 && (
            <Button type="button" variant="ghost" size="sm" onClick={clearHistory}>
              <Trash2 size={14} /> মুছুন
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {history.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">এখনো কোনো ক্লিপ তৈরি হয়নি।</p>
          ) : (
            <ul className="space-y-2">
              {history.map((h) => (
                <li key={h.id} className="flex items-center gap-2.5 text-[13px] border-b border-border-soft last:border-0 pb-2 last:pb-0">
                  <FileVideo size={14} className="text-muted-foreground shrink-0" />
                  <span className="flex-1 min-w-0 truncate [overflow-wrap:anywhere]">{h.name}</span>
                  <span className="text-success text-xs font-semibold shrink-0">Clip created</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      <p className="text-xs text-muted-foreground">
        নোট: এই হিস্টোরি শুধু নামের তালিকা রাখে (ব্রাউজারের LocalStorage-এ) — ভিডিও ফাইল ব্রাউজার বন্ধ করলে মুছে যায়,
        তাই ডাউনলোড করে সরাসরি ফোনে সেভ করে রাখুন।
      </p>
    </div>
  );
}

function guessExt(nameOrUrl: string) {
  const m = nameOrUrl.toLowerCase().match(/\.(mp4|webm|mov|m4v|mkv)(\?.*)?$/);
  return m ? `.${m[1]}` : ".mp4";
}
