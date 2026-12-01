import express from "express";
const app = express();
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const PAGES = 3;            // 5 x 200 events per refresh
const TTL_MS = 15000;
let cache = { ts: 0, data: [] };
let inflight = null;

const cents = (s) => { const v = Number(s); return Number.isFinite(v) ? Math.round(v * 100) : null; };

export function flatten(events) {
  const out = [];
  for (const ev of events) {
    for (const m of ev.markets || []) {
      if (m.status !== "active") continue;
      const yes = cents(m.yes_ask_dollars), no = cents(m.no_ask_dollars);
      if (yes === null || no === null || yes <= 0 || yes >= 100 || no <= 0 || no >= 100) continue;
      out.push({
        category: ev.category || "Other",
        event: ev.title || ev.event_ticker,
        ticker: m.ticker,
        title: m.title || m.yes_sub_title || m.ticker,
        yes, no,
        vol24: Number(m.volume_24h_fp) || 0,
        close: m.close_time || null
      });
    }
  }
  return out;
}

async function refresh() {
  const events = [];
  let cursor = "";
  for (let i = 0; i < PAGES; i++) {
    const u = new URL(BASE + "/events");
    u.searchParams.set("status", "open");
    u.searchParams.set("with_nested_markets", "true");
    u.searchParams.set("limit", "200");
    if (cursor) u.searchParams.set("cursor", cursor);
    const r = await fetch(u, { headers: { "User-Agent": "KalshCow/0.1", Accept: "application/json" }, signal: AbortSignal.timeout(25000) });
    if (!r.ok) throw new Error("Kalshi " + r.status);
    const j = await r.json();
    events.push(...(j.events || []));
    cursor = j.cursor;
    if (!cursor) break;
  }
  return flatten(events);
}

app.get("/api/live", async (_req, res) => {
  try {
    if (Date.now() - cache.ts > TTL_MS) {
      inflight ??= refresh().finally(() => (inflight = null));
      cache = { ts: Date.now(), data: await inflight };
    }
    res.json({ ts: cache.ts, markets: cache.data });
  } catch (e) {
    res.status(502).json({ error: String(e.message || e), ts: cache.ts, markets: cache.data });
  }
});

app.use(express.static("public"));
refresh().then((d) => (cache = { ts: Date.now(), data: d })).catch((e) => console.error("warmup failed", e.message));
const port = process.env.PORT || 3000;
if (process.argv[1]?.endsWith("server.js")) app.listen(port, () => console.log("Listening on " + port));
