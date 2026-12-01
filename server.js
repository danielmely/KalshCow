import express from "express";
const app = express();
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const HEADERS = { "User-Agent": "KalshCow/0.2", Accept: "application/json" };
let cache = { ts: 0, data: [], pass: 0, pages: 0, done: false };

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
        close: m.close_time || null,
        evt: m.event_ticker || null,
        stype: m.strike_type || null,
        floor: m.floor_strike ?? null,
        cap: m.cap_strike ?? null
      });
    }
  }
  return out;
}

// Kalshi's events endpoint ignores a category filter, so crawl every page
// in the background and publish the result when a full pass finishes.
// Prices are therefore up to about one pass old; the page shows the timestamp.
async function crawlOnce() {
  const all = [];
  let cursor = "", pages = 0;
  do {
    const u = new URL(BASE + "/events");
    u.searchParams.set("status", "open");
    u.searchParams.set("with_nested_markets", "true");
    u.searchParams.set("limit", "200");
    if (cursor) u.searchParams.set("cursor", cursor);
    const r = await fetch(u, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error("Kalshi " + r.status);
    const j = await r.json();
    all.push(...flatten(j.events || []));
    cursor = j.cursor;
    pages++;
    // publish partial results early so the first visit isn't empty
    if (!cache.done && pages % 5 === 0) cache = { ...cache, ts: Date.now(), data: all.slice(), pages };
  } while (cursor && pages < 150);
  cache = { ts: Date.now(), data: all, pass: cache.pass + 1, pages, done: true };
}

async function loop() {
  for (;;) {
    try { await crawlOnce(); }
    catch (e) { console.error("crawl failed:", e.message); cache.err = String(e.message); }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

app.get("/api/live", (_req, res) => {
  res.json({ ts: cache.ts, pass: cache.pass, complete: cache.done, error: cache.err && !cache.data.length ? cache.err : undefined, markets: cache.data });
});


// ---- Bitcoin spot + volatility (public endpoints, no keys) ----
let btc = { spot: null, source: null, vol: 0.5, volSource: "default 50%", ts: 0 };
async function getJson(url) {
  const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(url + " " + r.status);
  return r.json();
}
async function fetchSpot() {
  const tries = [
    ["Coinbase", async () => Number((await getJson("https://api.coinbase.com/v2/prices/BTC-USD/spot")).data.amount)],
    ["Kraken", async () => Number((await getJson("https://api.kraken.com/0/public/Ticker?pair=XBTUSD")).result.XXBTZUSD.c[0])],
    ["CoinGecko", async () => Number((await getJson("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd")).bitcoin.usd)]
  ];
  for (const [name, fn] of tries) {
    try { const v = await fn(); if (v > 0) return { spot: v, source: name }; } catch {}
  }
  return null;
}
async function fetchVol() {
  try {
    const c = await getJson("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=3600");
    const closes = c.map((x) => x[4]).reverse();           // oldest first
    const rets = [];
    for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1));
    const ann = sd * Math.sqrt(24 * 365);
    if (ann > 0.05 && ann < 5) return { vol: ann, volSource: "realized, last " + rets.length + " hourly returns" };
  } catch {}
  return null;
}
let lastVol = 0;
async function btcLoop() {
  for (;;) {
    const s = await fetchSpot();
    if (s) btc = { ...btc, ...s, ts: Date.now() };
    if (Date.now() - lastVol > 300000) { const v = await fetchVol(); if (v) { btc = { ...btc, ...v }; lastVol = Date.now(); } }
    await new Promise((r) => setTimeout(r, 10000));
  }
}
app.get("/api/btc", (_req, res) => res.json(btc));

app.use(express.static("public"));
const port = process.env.PORT || 3000;
if (process.argv[1]?.endsWith("server.js")) { app.listen(port, () => console.log("Listening on " + port)); loop(); btcLoop(); }
