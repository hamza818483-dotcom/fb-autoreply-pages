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
import { Label } from "@/components/ui/label";

type Offender = { user_id: string; user_name: string | null; offence_count: number; last_keyword: string | null; blocked_at: string | null };

export default function BannedKeywordsPage() {
  const sb = React.useMemo(() => createClient(), []);
  const { currentPageId, isExpired } = usePages();
  const [keywords, setKeywords] = React.useState("");
  const [offenders, setOffenders] = React.useState<Offender[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [msg, setMsg] = React.useState<{ text: string; ok: boolean } | null>(null);

  const load = React.useCallback(async () => {
    if (!currentPageId) { setLoading(false); return; }
    setLoading(true);
    const { data } = await sb.from("banned_keywords").select("keywords").eq("page_id", currentPageId).maybeSingle();
    setKeywords(data?.keywords || "");
    const { data: off } = await sb.from("banned_offenders").select("user_id,user_name,offence_count,last_keyword,blocked_at").eq("page_id", currentPageId).order("offence_count", { ascending: false }).limit(50);
    setOffenders((off as Offender[]) || []);
    setLoading(false);
  }, [sb, currentPageId]);

  React.useEffect(() => { load(); }, [load]);

  async function save() {
    if (!currentPageId) { setMsg({ text: "Please select a page first", ok: false }); return; }
    setSaving(true);
    const clean = keywords.split(",").map((k) => k.trim()).filter(Boolean).join(", ");
    const { error } = await sb.from("banned_keywords").upsert({ page_id: currentPageId, keywords: clean, updated_at: new Date().toISOString() }, { onConflict: "page_id" });
    setSaving(false);
    if (error) { setMsg({ text: error.message, ok: false }); return; }
    setKeywords(clean);
    setMsg({ text: "Saved successfully", ok: true });
  }

  const count = keywords.split(",").map((k) => k.trim()).filter(Boolean).length;

  return (
    <div>
      <FeatureHeader icon={Ban} title="Banned Keyword" desc="Ei keyword comment-e thakle comment instant delete, 2nd bar korle page theke block" />
      <Card className="p-4 sm:p-5">
        <Label>Banned Keywords (comma separated)</Label>
        <Textarea
          value={keywords}
          onChange={(e) => setKeywords(e.target.value)}
          placeholder="spam, fake, বাজে, ..."
          rows={5}
          disabled={isExpired || loading}
          className="mt-2"
        />
        <p className="text-[11px] text-muted-foreground mt-1.5">
          {count} keyword · Bangla + English, case-insensitive. 1st bar: comment delete. 2nd bar: page theke block.
        </p>
        {msg && <p className={`text-[13px] mt-2 ${msg.ok ? "text-green-600" : "text-destructive"}`}>{msg.text}</p>}
        <Button onClick={save} disabled={isExpired || saving || loading} className="mt-3">
          {saving ? "Saving..." : "Save"}
        </Button>
      </Card>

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
