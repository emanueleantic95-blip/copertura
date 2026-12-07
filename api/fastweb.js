// Funzione server (Vercel) che interroga il servizio ufficiale MCP di Fastweb.
// Documentazione pubblica: https://www.fastweb.it/mcp-ai-assistant/
// Azioni:
//   GET /api/fastweb?action=search&address=Via Roma 10, Torino
//   GET /api/fastweb?action=search&street_id=...&house_number=10
//   GET /api/fastweb?action=coverage&address_id=...

const MCP_URL = "https://www.fastweb.it/mcp/";

async function callTool(name, args) {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": "copertura.energiacastiglionese.it",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error("Fastweb ha risposto " + res.status);

  let text = await res.text();
  // Il server può rispondere in JSON semplice o in formato event-stream
  if (text.trim().startsWith("event:") || text.includes("\ndata:")) {
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    text = line ? line.slice(5) : "{}";
  }
  const json = JSON.parse(text);
  if (json.error) throw new Error(json.error.message || "Errore Fastweb");
  const r = json.result || {};
  if (r.structuredContent) return r.structuredContent;
  const t = (r.content || []).find((c) => c.type === "text");
  return t ? JSON.parse(t.text) : {};
}

const clean = (v, max) =>
  typeof v === "string" ? v.trim().slice(0, max) : "";

// Limiti contro gli abusi: una verifica completa usa 2-3 richieste.
const LIMITS = { perMinute: 40, perHour: 300, globalPerMinute: 600 };
const hits = new Map();
let globalHits = [];
function isLimited(ip) {
  const now = Date.now();
  globalHits = globalHits.filter((t) => now - t < 60000);
  const list = (hits.get(ip) || []).filter((t) => now - t < 3600000);
  const lastMinute = list.filter((t) => now - t < 60000).length;
  if (lastMinute >= LIMITS.perMinute || list.length >= LIMITS.perHour || globalHits.length >= LIMITS.globalPerMinute) {
    hits.set(ip, list);
    return true;
  }
  list.push(now);
  globalHits.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 3600000) hits.delete(k);
  }
  return false;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const ip = String(req.headers["x-real-ip"] || req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "anonimo";
  if (isLimited(ip)) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({ ok: false, error: "Troppe verifiche in poco tempo. Riprova tra un minuto." });
  }
  const q = req.query || {};
  const action = clean(q.action, 20);

  try {
    if (action === "search") {
      const args = {};
      const address = clean(q.address, 120);
      const streetId = clean(q.street_id, 2048);
      const house = clean(q.house_number, 16);
      if (streetId) {
        args.street_id = streetId;
        if (house) args.house_number = house;
      } else if (address.length >= 5) {
        args.address = address;
      } else {
        return res.status(400).json({ ok: false, error: "Indirizzo troppo corto" });
      }
      const out = await callTool("search_address", args);
      const d = out.data || {};
      return res.status(200).json({
        ok: out.ok !== false,
        streets: (d.streets || []).map((s) => ({ id: s.street_id, label: s.label })),
        addresses: (d.candidates || []).map((c) => ({ id: c.address_id, label: c.label })),
        warnings: out.warnings || [],
        errors: out.errors || [],
      });
    }

    if (action === "coverage") {
      const addressId = clean(q.address_id, 4096);
      if (!addressId) return res.status(400).json({ ok: false, error: "Manca l'indirizzo" });
      const out = await callTool("check_coverage", { address_id: addressId });
      const d = out.data || {};
      return res.status(200).json({
        ok: out.ok !== false,
        covered: !!d.covered,
        address: d.address || "",
        technology: d.technology,
        network: d.network_label,
        agcomLabel: d.agcom_label,
        downMbps: d.max_download_mbps,
        upMbps: d.max_upload_mbps,
        estimatedDownload: d.estimated_download,
        offers: (d.sellable_offers || []).map((o) =>
          typeof o === "string" ? o : o.name || o.offer_id || ""
        ).filter(Boolean),
        warnings: out.warnings || [],
        errors: out.errors || [],
      });
    }

    return res.status(400).json({ ok: false, error: "Azione non valida" });
  } catch (e) {
    return res.status(502).json({
      ok: false,
      error: "Servizio Fastweb non raggiungibile al momento",
      detail: String(e.message || e).slice(0, 200),
    });
  }
}
