"use client";
export const runtime = "edge";
import * as React from "react";
import Link from "next/link";
import { Download, RotateCcw, Trophy, Upload, Users } from "lucide-react";
import { FeatureHeader } from "@/components/feature-header";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

// Random Winner, moved here from the main website (atlascourses.com
// /admin/random-winner) so it lives next to the Comment Collector that
// feeds it: collect comments on /export, tap "Random Winner", and the
// collected CSV is handed over via sessionStorage — no download/re-upload
// round-trip. Uploading a previously downloaded Collector CSV still works.

// Must match the key /export writes before routing here.
const RANDOM_WINNER_CSV_KEY = "atlas:random-winner-csv";

interface CommentRow {
  id: string;
  name: string;
  totalComments: number;
  allComments: string[];
}

const SLICE_COLORS = [
  "#6366f1", "#ec4899", "#f59e0b", "#10b981", "#3b82f6", "#ef4444",
  "#8b5cf6", "#14b8a6", "#f97316", "#84cc16", "#06b6d4", "#d946ef",
];

// Minimal RFC-4180 CSV parser (quoted fields, embedded commas/newlines,
// doubled quotes) — the Collector CSV quotes every field, and this app has
// no CSV library dependency to lean on.
function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field); field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0].trim() !== "") rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.length > 1 || row[0].trim() !== "") rows.push(row);
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, i) => { obj[h] = r[i] ?? ""; });
    return obj;
  });
}

function rowsFromCsv(csv: string): CommentRow[] {
  // Accept the current Collector format (name,total_comments,comments —
  // comments = unique comments, comma-separated; total_comments counts
  // repeats too), the previous format (...,all_comments joined with " | "),
  // header aliases, and one-row-per-comment CSVs (name,message). Rows for
  // the same account are merged: unique comments union, total kept.
  const byKey = new Map<string, CommentRow & { explicitTotal: boolean }>();
  for (const r of parseCsv(csv)) {
    const name = (r.name || r.commenter_name || r["commenter name"] || "").trim();
    if (!name) continue;
    const legacy = r.all_comments !== undefined && r.comments === undefined && r.comment === undefined;
    const rawComments = r.comments ?? r.comment ?? r.all_comments ?? r.message ?? "";
    const comments = rawComments
      .split(legacy ? "|" : ",")
      .map((m) => m.trim())
      .filter(Boolean);
    const total = parseInt(r.total_comments || r.total_comment || r["total comment"] || r.total || "", 10);
    const id = (r.commenter_id || "").trim();
    const key = id ? `id:${id}` : `name:${name.toLowerCase()}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        id,
        name,
        totalComments: Number.isFinite(total) ? total : Math.max(comments.length, 1),
        allComments: [...new Set(comments)],
        explicitTotal: Number.isFinite(total),
      });
    } else {
      existing.allComments = [...new Set([...existing.allComments, ...comments])];
      if (Number.isFinite(total)) {
        existing.totalComments = existing.explicitTotal
          ? Math.max(existing.totalComments, total)
          : total;
        existing.explicitTotal = true;
      } else if (!existing.explicitTotal) {
        existing.totalComments += Math.max(comments.length, 1);
      }
    }
  }
  return [...byKey.values()].map(({ explicitTotal, ...row }) => row);
}

export default function RandomWinnerPage() {
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const [entries, setEntries] = React.useState<CommentRow[]>([]);
  const [sourceName, setSourceName] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [spinning, setSpinning] = React.useState(false);
  const [rotation, setRotation] = React.useState(0);
  const [winner, setWinner] = React.useState<CommentRow | null>(null);

  const loadCsv = React.useCallback((csv: string, source: string) => {
    const rows = rowsFromCsv(csv);
    if (rows.length === 0) {
      setError("CSV-তে কোনো 'name' কলাম বা ডেটা পাওয়া যায়নি");
      return false;
    }
    setEntries(rows);
    setSourceName(source);
    setWinner(null);
    setRotation(0);
    setError(null);
    return true;
  }, []);

  // Handoff from Comment Collector (/export): it stashes the collected CSV
  // in sessionStorage and routes here, so the wheel is ready immediately.
  React.useEffect(() => {
    try {
      const raw = sessionStorage.getItem(RANDOM_WINNER_CSV_KEY);
      if (!raw) return;
      sessionStorage.removeItem(RANDOM_WINNER_CSV_KEY);
      const parsed = JSON.parse(raw) as { csv?: string; postId?: string };
      if (parsed.csv) {
        loadCsv(parsed.csv, parsed.postId ? `Comment Collector · Post ${parsed.postId}` : "Comment Collector");
      }
    } catch {
      // A broken handoff just falls back to the upload/collect options.
    }
  }, [loadCsv]);

  // One slice per unique commenter — keyed by Facebook ID when the Collector
  // found one (two people can share a display name), else by name. No
  // weighting by comment count: 100% random, everyone equal.
  const uniqueEntries: CommentRow[] = (() => {
    const seen = new Set<string>();
    const out: CommentRow[] = [];
    for (const e of entries) {
      const key = e.id ? `id:${e.id}` : `name:${e.name.trim().toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(e);
      }
    }
    return out;
  })();

  async function handleFileSelect(f: File | null) {
    if (!f) return;
    if (!f.name.toLowerCase().endsWith(".csv")) {
      setError("শুধু CSV ফাইল আপলোড করুন");
      return;
    }
    try {
      loadCsv(await f.text(), f.name);
    } catch {
      setError("CSV পড়তে ব্যর্থ হয়েছে");
    }
  }

  function resetAll() {
    setEntries([]);
    setSourceName(null);
    setWinner(null);
    setRotation(0);
    setError(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function spin() {
    if (uniqueEntries.length < 2 || spinning) return;
    setWinner(null);

    // True randomness: pick the winner index FIRST with crypto randomness,
    // then compute whatever wheel rotation lands the pointer on that slice
    // — the animation is cosmetic, the pick is not derived from where the
    // wheel "happens" to stop.
    const rand = new Uint32Array(1);
    crypto.getRandomValues(rand);
    const winnerIndex = rand[0] % uniqueEntries.length;
    const sliceAngle = 360 / uniqueEntries.length;
    // Pointer is fixed at the top (12 o'clock / 0deg). Slice i occupies
    // [i*sliceAngle, (i+1)*sliceAngle) clockwise from 0deg, so the wheel's
    // 0deg mark must end at -(winnerIndex*sliceAngle + sliceAngle/2).
    const targetAngle = winnerIndex * sliceAngle + sliceAngle / 2;
    const extraSpins = 6 + Math.floor(Math.random() * 3);
    const finalRotation = rotation + extraSpins * 360 + (360 - targetAngle) - (rotation % 360);

    setSpinning(true);
    setRotation(finalRotation);
    window.setTimeout(() => {
      setSpinning(false);
      setWinner(uniqueEntries[winnerIndex]);
    }, 5200);
  }

  return (
    <div>
      <FeatureHeader icon={Trophy} title="Random Winner" desc="Spin the wheel, pick a 100% random winner" />

      {error && (
        <div className="text-[13px] mb-3.5 px-3 py-2 rounded-xl border bg-destructive/10 text-destructive border-destructive/20">
          {error}
        </div>
      )}

      {entries.length === 0 ? (
        <Card className="text-center">
          <p className="text-xs text-muted-foreground mb-4 leading-relaxed">
            Comment Collector দিয়ে কমেন্ট সংগ্রহ করে সরাসরি এখানে স্পিন করো, অথবা আগের ডাউনলোড করা
            Collector CSV (name, total_comments, comments কলাম) আপলোড করো।
          </p>
          <div className="flex flex-col sm:flex-row gap-2.5 justify-center">
            <Button asChild>
              <Link href="/export"><Download size={16} /> Comment Collector থেকে সংগ্রহ করো</Link>
            </Button>
            <Button variant="secondary" onClick={() => fileInputRef.current?.click()}>
              <Upload size={16} /> CSV আপলোড করো
            </Button>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv"
            className="hidden"
            onChange={(e) => handleFileSelect(e.target.files?.[0] || null)}
          />
        </Card>
      ) : (
        <>
          <Card className="mb-4 !p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm min-w-0">
                <Users size={16} className="text-muted-foreground shrink-0" />
                <span className="break-words">
                  <strong>{sourceName}</strong> — {uniqueEntries.length} জন কমেন্টকারী, মোট{" "}
                  {entries.reduce((sum, e) => sum + e.totalComments, 0)} কমেন্ট
                </span>
              </div>
              <Button variant="secondary" size="sm" onClick={resetAll}>
                <RotateCcw size={14} /> নতুন করে শুরু
              </Button>
            </div>
          </Card>

          {uniqueEntries.length < 2 ? (
            <Card className="text-center text-sm text-muted-foreground">
              স্পিন করার জন্য অন্তত ২ জন ইউনিক কমেন্টকারী দরকার।
            </Card>
          ) : (
            <div className="flex flex-col items-center gap-6 py-2">
              <div className="relative" style={{ width: 300, height: 300, maxWidth: "100%" }}>
                <div
                  className="absolute left-1/2 -translate-x-1/2 z-10"
                  style={{ top: -6, width: 0, height: 0, borderLeft: "14px solid transparent", borderRight: "14px solid transparent", borderTop: "22px solid #e11d48" }}
                />
                <svg
                  viewBox="0 0 300 300"
                  width={300}
                  height={300}
                  style={{
                    maxWidth: "100%",
                    transform: `rotate(${rotation}deg)`,
                    transition: spinning ? "transform 5.2s cubic-bezier(0.17, 0.67, 0.12, 0.99)" : "none",
                  }}
                >
                  {uniqueEntries.map((entry, i) => {
                    const sliceAngle = 360 / uniqueEntries.length;
                    const startAngle = i * sliceAngle;
                    const endAngle = startAngle + sliceAngle;
                    const toRad = (deg: number) => ((deg - 90) * Math.PI) / 180;
                    const cx = 150, cy = 150, r = 148;
                    const x1 = cx + r * Math.cos(toRad(startAngle));
                    const y1 = cy + r * Math.sin(toRad(startAngle));
                    const x2 = cx + r * Math.cos(toRad(endAngle));
                    const y2 = cy + r * Math.sin(toRad(endAngle));
                    const largeArc = sliceAngle > 180 ? 1 : 0;
                    const midAngle = startAngle + sliceAngle / 2;
                    const labelR = r * 0.62;
                    const lx = cx + labelR * Math.cos(toRad(midAngle));
                    const ly = cy + labelR * Math.sin(toRad(midAngle));
                    const showLabel = uniqueEntries.length <= 24;
                    return (
                      <g key={`${entry.id || entry.name}-${i}`}>
                        <path
                          d={`M${cx},${cy} L${x1},${y1} A${r},${r} 0 ${largeArc} 1 ${x2},${y2} Z`}
                          fill={SLICE_COLORS[i % SLICE_COLORS.length]}
                          stroke="#fff"
                          strokeWidth={1}
                        />
                        {showLabel && (
                          <text
                            x={lx}
                            y={ly}
                            fill="#fff"
                            fontSize={uniqueEntries.length > 10 ? 8 : 11}
                            fontWeight={600}
                            textAnchor="middle"
                            dominantBaseline="middle"
                            transform={`rotate(${midAngle}, ${lx}, ${ly})`}
                          >
                            {entry.name.length > 12 ? entry.name.slice(0, 11) + "…" : entry.name}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </svg>
              </div>

              <Button size="lg" disabled={spinning} onClick={spin}>
                <Trophy size={16} /> {spinning ? "ঘুরছে..." : winner ? "আবার স্পিন করো" : "স্পিন করো"}
              </Button>

              {winner && !spinning && (
                <Card className="w-full text-center border-amber-400">
                  <Trophy size={32} className="mx-auto text-amber-500" />
                  <p className="text-sm text-muted-foreground mt-2">বিজয়ী</p>
                  <p className="text-2xl font-bold break-words">{winner.name}</p>
                  <p className="text-xs text-muted-foreground mt-1">{winner.totalComments} টি কমেন্ট করেছেন</p>
                  {winner.allComments[0] && (
                    <p className="text-sm text-muted-foreground italic mt-2 break-words">&ldquo;{winner.allComments[0]}&rdquo;</p>
                  )}
                </Card>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
