"use client";
export const runtime = "edge";
import * as React from "react";
import { Ban } from "lucide-react";
import { createClient } from "@/lib/supabase";
import { usePages } from "@/components/providers/pages-provider";
import { FeatureHeader } from "@/components/feature-header";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Offender = { user_id: string; user_name: string | null; offence_count: number; last_keyword: string | null; blocked_at: string | null };
type SavedList = { id: number; name: string; keywords: string; is_active: boolean; created_at: string; updated_at: string };

const cleanKw = (s: string) => s.split(",").map((k) => k.trim()).filter(Boolean).join(", ");
const kwCount = (s: string) => s.split(",").map((k) => k.trim()).filter(Boolean).length;
const fmtDate = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

export default function BannedKeywordsPage() {
  const sb = React.useMemo(() => createClient(), []);
  const { currentPageId, isExpired } = usePages();
  const [name, setName] = React.useState("");
  const [keywords, setKeywords] = React.useState("");
  const [lists, setLists] = React.useState<SavedList[]>([]);
  const [editingId, setEditingId] = React.useState<number | null>(null);
  const [offenders, setOffenders] = React.useState<Offender[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [msg, setMsg] = React.useState<{ text: string; ok: boolean } | null>(null);

  const load = React.useCallback(async () => {
    if (!currentPageId) { setLoading(false); return; }
    setLoading(true);
    const { data } = await sb.from("banned_keyword_lists").select("id,name,keywords,is_active,created_at,updated_at").eq("page_id", currentPageId).order("created_at", { ascending: false });
    setLists((data as SavedList[]) || []);
    const { data: off } = await sb.from("banned_offenders").select("user_id,user_name,offence_count,last_keyword,blocked_at").eq("page_id", currentPageId).order("offence_count", { ascending: false }).limit(50);
    setOffenders((off as Offender[]) || []);
    setLoading(false);
  }, [sb, currentPageId]);

  React.useEffect(() => { load(); }, [load]);

  async function syncActive(kw: string) {
    // webhook reads banned_keywords mirror
    return sb.from("banned_keywords").upsert({ page_id: currentPageId, keywords: kw, updated_at: new Date().toISOString() }, { onConflict: "page_id" });
  }

  async function save() {
    if (!currentPageId) { setMsg({ text: "Please select a page first", ok: false }); return; }
    const clean = cleanKw(keywords);
    if (!clean) { setMsg({ text: "Keyword likho age", ok: false }); return; }
    setSaving(true);
    const now = new Date().toISOString();
    if (editingId) {
      const wasActive = lists.find((l) => l.id === editingId)?.is_active;
      const { error } = await sb.from("banned_keyword_lists").update({ name: name.trim() || "Saved List", keywords: clean, updated_at: now }).eq("id", editingId);
      if (!error && wasActive) await syncActive(clean);
      setSaving(false);
      if (error) { setMsg({ text: error.message, ok: false }); return; }
      setMsg({ text: "List update hoyeche", ok: true });
    } else {
      // each save = new saved entry below, becomes active
      await sb.from("banned_keyword_lists").update({ is_active: false }).eq("page_id", currentPageId);
      const autoName = name.trim() || `Saved List ${lists.length + 1}`;
      const { error } = await sb.from("banned_keyword_lists").insert({ page_id: currentPageId, name: autoName, keywords: clean, is_active: true });
      if (!error) await syncActive(clean);
      setSaving(false);
      if (error) { setMsg({ text: error.message, ok: false }); return; }
      setMsg({ text: "Saved — niche saved list-e add hoyeche, active-o hoyeche", ok: true });
    }
    setName(""); setKeywords(""); setEditingId(null);
    load();
  }

  function edit(l: SavedList) {
    setEditingId(l.id); setName(l.name); setKeywords(l.keywords); setMsg(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function apply(l: SavedList) {
    if (!currentPageId) return;
    setSaving(true);
    await sb.from("banned_keyword_lists").update({ is_active: false }).eq("page_id", currentPageId);
    const { error } = await sb.from("banned_keyword_lists").update({ is_active: true, updated_at: new Date().toISOString() }).eq("id", l.id);
    if (!error) await syncActive(l.keywords);
    setSaving(false);
    setMsg(error ? { text: error.message, ok: false } : { text: `"${l.name}" active hoyeche`, ok: true });
    load();
  }

  async function remove(l: SavedList) {
    if (!confirm(`"${l.name}" delete korba?`)) return;
    const { error } = await sb.from("banned_keyword_lists").delete().eq("id", l.id);
    if (error) { setMsg({ text: error.message, ok: false }); return; }
    if (l.is_active) await syncActive("");
    if (editingId === l.id) { setEditingId(null); setName(""); setKeywords(""); }
    setMsg({ text: "List delete hoyeche", ok: true });
    load();
  }

  return (
    <div>
      <FeatureHeader icon={Ban} title="Banned Keyword" desc="Ei keyword comment-e thakle comment instant delete, 2nd bar korle page theke block" />
      <Card className="p-4 sm:p-5">
        <Label>List Name (optional)</Label>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Spam List" disabled={isExpired || loading} className="mt-2" />
        <Label className="mt-4 block">Banned Keywords (comma separated)</Label>
        <Textarea
          value={keywords}
          onChange={(e) => setKeywords(e.target.value)}
          placeholder="spam, fake, বাজে, ..."
          rows={5}
          disabled={isExpired || loading}
          className="mt-2"
        />
        <p className="text-[11px] text-muted-foreground mt-1.5">
          {kwCount(keywords)} keyword · Bangla + English, case-insensitive. Save korle niche alada saved list hobe + active hobe. 1st bar: comment delete. 2nd bar: page theke block.
        </p>
        {msg && <p className={`text-[13px] mt-2 ${msg.ok ? "text-green-600" : "text-destructive"}`}>{msg.text}</p>}
        <div className="flex gap-2 mt-3">
          <Button onClick={save} disabled={isExpired || saving || loading}>
            {saving ? "Saving..." : editingId ? "Update List" : "Save"}
          </Button>
          {editingId && (
            <Button variant="secondary" onClick={() => { setEditingId(null); setName(""); setKeywords(""); }}>Cancel Edit</Button>
          )}
        </div>
      </Card>

      <h2 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mt-6 mb-3">Saved Lists</h2>
      {lists.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">Ekhono kono saved list nai. Upor theke Save korlei ekhane alada kore thakbe.</p>
      ) : (
        <div className="space-y-2">
          {lists.map((l) => (
            <Card key={l.id} className={`p-3.5 ${l.is_active ? "border-green-500" : ""}`}>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[14px] font-semibold truncate">
                    {l.name} {l.is_active && <span className="text-[11px] font-bold text-green-600">● ACTIVE</span>}
                  </div>
                  <div className="text-[11px] text-muted-foreground">{kwCount(l.keywords)} keyword · {fmtDate(l.created_at)}</div>
                </div>
              </div>
              <p className="text-[12px] mt-1.5 break-words">{l.keywords}</p>
              <div className="flex gap-2 mt-2.5">
                <Button size="sm" variant="secondary" onClick={() => edit(l)} disabled={isExpired}>Edit</Button>
                {!l.is_active && <Button size="sm" variant="secondary" onClick={() => apply(l)} disabled={isExpired || saving}>Apply (Active Koro)</Button>}
                <Button size="sm" variant="secondary" onClick={() => remove(l)} disabled={isExpired}>Delete</Button>
              </div>
            </Card>
          ))}
        </div>
      )}

      <h2 className="text-xs font-bold uppercase tracking-wider text-muted-foreground mt-6 mb-3">Offenders</h2>
      {offenders.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">Ekhono kew banned keyword use kore ni.</p>
      ) : (
        <div className="space-y-2">
          {offenders.map((o) => (
            <Card key={o.user_id} className="p-3.5 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[14px] font-semibold truncate">{o.user_name || o.user_id}</div>
                <div className="text-[11px] text-muted-foreground">Last keyword: {o.last_keyword || "-"}</div>
              </div>
              <div className="text-right shrink-0">
                <div className="text-[14px] font-bold">{o.offence_count} bar</div>
                <div className={`text-[11px] font-semibold ${o.blocked_at ? "text-destructive" : "text-muted-foreground"}`}>
                  {o.blocked_at ? "Blocked" : "Warning"}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
