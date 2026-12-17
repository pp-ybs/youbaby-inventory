// Supplier invoice reader for the Supplies section.
// POST {file_b64, media_type, materials:[{id,name,last_price}]} from a signed-in user.
// Returns {ok:true, invoice:{supplier,bill_no,date,currency,prices_include_vat,vat_rate,lines:[...] ,total}}
// or {ok:false, reason, message}. Nothing is saved here: the app shows the lines for
// review and saves only what the person confirms.
// Requires ANTHROPIC_API_KEY as a Supabase Edge Function secret (same as suggest-item).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } });

const MEDIA = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
const MODEL = "claude-sonnet-5-5";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json(405, { ok: false, reason: "method_not_allowed" });
  // Only signed-in staff: the public anon key also passes the gateway's JWT check.
  try {
    const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").split(".")[1] || "";
    const claims = JSON.parse(atob(tok.replace(/-/g, "+").replace(/_/g, "/")));
    if (claims?.role !== "authenticated") return json(401, { ok: false, reason: "sign_in", message: "Please sign in to read invoices." });
  } catch { return json(401, { ok: false, reason: "sign_in", message: "Please sign in to read invoices." }); }
  const KEY = Deno.env.get("ANTHROPIC_API_KEY");
  if (!KEY) return json(200, { ok: false, reason: "no_api_key", message: "Invoice reading needs ANTHROPIC_API_KEY set in Supabase Edge Function secrets." });

  let p: any;
  try { p = await req.json(); } catch { return json(400, { ok: false, reason: "bad_json" }); }
  const file = typeof p.file_b64 === "string" ? p.file_b64 : "";
  const media = typeof p.media_type === "string" ? p.media_type : "";
  if (!file || !MEDIA.has(media)) return json(400, { ok: false, reason: "bad_file", message: "Send a PDF, JPG, PNG or WEBP." });
  if (file.length > 14_000_000) return json(413, { ok: false, reason: "too_big", message: "The file is too large (max about 10 MB)." });
  const mats = (Array.isArray(p.materials) ? p.materials : []).slice(0, 200).map((m: any) => ({
    id: String(m?.id || "").slice(0, 60), name: String(m?.name || "").slice(0, 120),
    last_price: typeof m?.last_price === "number" ? m.last_price : null,
  })).filter((m: any) => m.id && m.name);

  const system = `You read supplier invoices for a photography studio that buys packaging (album boxes, shopping bags, etc.).
Extract every purchased line exactly as printed. Never invent numbers; if a value is not on the document use null.
For each line give unit_price_excl_vat: the price of ONE unit before VAT. If the printed unit price already includes VAT, divide it out using the invoice's VAT rate. If only a line total is printed, divide it by the quantity.
Match each line to one of the studio's materials when the description clearly refers to it (size in cm is the strongest clue, e.g. 28x23x5 = the 21x21 album box). Use null for material_id when unsure or when it is something else (delivery, design, printing plate...). Set kind: "goods" for physical items, "service" for delivery/design/printing setup/other charges.
Dates as YYYY-MM-DD. Return STRICT JSON only:
{"supplier":"","bill_no":"","date":"","currency":"AED","prices_include_vat":false,"vat_rate":5,
 "lines":[{"description":"","qty":0,"unit_price_excl_vat":0,"line_total_excl_vat":0,"material_id":null,"kind":"goods","confidence":"high|medium|low"}],
 "subtotal_excl_vat":0,"vat_amount":0,"total_incl_vat":0,"notes":""}`;
  const block = media === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: media, data: file } }
    : { type: "image", source: { type: "base64", media_type: media, data: file } };
  const text = `The studio's materials (id | name | last unit price before VAT):\n${
    mats.map((m: any) => `${m.id} | ${m.name} | ${m.last_price ?? "?"}`).join("\n") || "(none yet)"}\nRead this invoice.`;

  let up: Response;
  try {
    up = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 4000, system, messages: [{ role: "user", content: [block, { type: "text", text }] }] }),
    });
  } catch (e) {
    return json(200, { ok: false, reason: "upstream_unreachable", message: String((e as any)?.message || e) });
  }
  if (!up.ok) {
    const t = await up.text().catch(() => "");
    if (/credit balance/i.test(t)) return json(200, { ok: false, reason: "no_credit", message: "Invoice reading is paused: the Anthropic account used by this app has no credit left. Top it up in the Anthropic Console, then try again." });
    return json(200, { ok: false, reason: "upstream_error", status: up.status, message: "The invoice reader had a problem (" + up.status + "). Please try again in a minute." });
  }
  const data = await up.json();
  const out = ((data?.content || []).find((b: any) => b?.type === "text")?.text || "").trim();
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) return json(200, { ok: false, reason: "no_json", message: "Couldn't read an invoice in this file." });
  let r: any;
  try { r = JSON.parse(m[0]); } catch { return json(200, { ok: false, reason: "bad_json", message: "Couldn't read an invoice in this file." }); }

  const num = (v: unknown) => (typeof v === "number" && isFinite(v) ? v : (typeof v === "string" && v.trim() !== "" && isFinite(+v) ? +v : null));
  const str = (v: unknown, n: number) => (typeof v === "string" ? v.trim().slice(0, n) : "");
  const ids = new Set(mats.map((x: any) => x.id));
  const lines = (Array.isArray(r.lines) ? r.lines : []).slice(0, 60).map((l: any) => ({
    description: str(l?.description, 200),
    qty: num(l?.qty),
    unit_price_excl_vat: num(l?.unit_price_excl_vat),
    line_total_excl_vat: num(l?.line_total_excl_vat),
    material_id: ids.has(l?.material_id) ? l.material_id : null,
    kind: l?.kind === "service" ? "service" : "goods",
    confidence: ["high", "medium", "low"].includes(l?.confidence) ? l.confidence : "medium",
  }));
  return json(200, {
    ok: true,
    invoice: {
      supplier: str(r.supplier, 120), bill_no: str(r.bill_no, 60),
      date: /^\d{4}-\d{2}-\d{2}$/.test(r.date || "") ? r.date : "",
      currency: str(r.currency, 6) || "AED",
      prices_include_vat: !!r.prices_include_vat, vat_rate: num(r.vat_rate),
      subtotal_excl_vat: num(r.subtotal_excl_vat), vat_amount: num(r.vat_amount), total_incl_vat: num(r.total_incl_vat),
      notes: str(r.notes, 400), lines,
    },
  });
});
