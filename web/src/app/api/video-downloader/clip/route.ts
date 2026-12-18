export const runtime = "edge";
export const dynamic = "force-dynamic";

// Instant clip proxy: forwards the selected span to the Render backend
// /clip endpoint (ffmpeg stream-copy) and streams the cut back.
export async function GET(request: Request) {
  const backend = process.env.RENDER_API_URL?.trim().replace(/\/+$/, "");
  const apiKey = process.env.SELF_API_KEY;
  if (!backend || !apiKey) {
    return new Response(JSON.stringify({ error: true, message: "Video Saver backend is not configured yet." }), {
      status: 503, headers: { "Content-Type": "application/json" },
    });
  }
  const params = new URL(request.url).searchParams;
  const url = params.get("url") || "";
  const start = Number(params.get("start") || 0);
  const end = Number(params.get("end") || 0);
  if (!url || !(end > start)) {
    return new Response(JSON.stringify({ error: true, message: "Valid url, start and end are required." }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  }
  const endpoint = new URL("/clip", backend);
  endpoint.searchParams.set("url", url);
  endpoint.searchParams.set("start", String(start));
  endpoint.searchParams.set("end", String(end));
  const formatId = params.get("format_id");
  if (formatId) endpoint.searchParams.set("format_id", formatId);
  const upstream = await fetch(endpoint.toString(), { headers: { "x-api-key": apiKey } });
  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => "");
    return new Response(text || JSON.stringify({ error: true, message: "Clip failed." }), {
      status: upstream.status || 502, headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": "video/mp4",
      "Content-Disposition": 'attachment; filename="clip.mp4"',
      "Cache-Control": "no-store",
    },
  });
}
