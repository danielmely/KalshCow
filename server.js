import express from "express";
import crypto from "crypto";
import { WebSocket } from "ws";
import * as cal from "./calibrate.js";
import * as bt from "./backtest.js";
const app = express();
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const HEADERS = { "User-Agent": "KalshCow/0.2", Accept: "application/json" };
let cache = { ts: 0, data: [], pass: 0, pages: 0, done: false };
let byTicker = new Map();
const pending = new Map();
export function applyQuote(ticker, yes, no) {
  const m = byTicker.get(ticker);
  if (!m || !Number.isFinite(yes) || !Number.isFinite(no)) return false;
  if (m.yes === yes && m.no === no) return false;
  if (yes <= 0 || yes >= 100 || no <= 0 || no >= 100) return false;
  m.yes = yes; m.no = no; pending.set(ticker, { t: ticker, yes, no });
  return true;
}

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
    if (!cache.done && pages % 5 === 0) { cache = { ...cache, ts: Date.now(), data: all.slice(), pages }; byTicker = new Map(all.map((x) => [x.ticker, x])); }
  } while (cursor && pages < 150);
  cache = { ts: Date.now(), data: all, pass: cache.pass + 1, pages, done: true };
  byTicker = new Map(all.map((x) => [x.ticker, x]));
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
    if (Date.now() - btc.ts > 15000) { const s = await fetchSpot(); if (s) btc = { ...btc, ...s, ts: Date.now() }; }
    if (Date.now() - lastVol > 300000) { const v = await fetchVol(); if (v) { btc = { ...btc, ...v }; lastVol = Date.now(); } }
    await new Promise((r) => setTimeout(r, 10000));
  }
}
app.get("/api/btc", (_req, res) => res.json(btc));

// ---- Real-time layer: SSE to browsers ----
const clients = new Set();
const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const broadcast = (event, data) => { for (const c of clients) send(c, event, data); };
app.get("/api/stream", (req, res) => {
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.flushHeaders();
  clients.add(res);
  send(res, "btc", btc);
  req.on("close", () => clients.delete(res));
});
setInterval(() => { for (const c of clients) c.write(": ping\n\n"); }, 20000);

let btcDirty = false;
function startBtcWs() {
  const ws = new WebSocket("wss://ws-feed.exchange.coinbase.com");
  ws.on("open", () => ws.send(JSON.stringify({ type: "subscribe", product_ids: ["BTC-USD"], channels: ["ticker"] })));
  ws.on("message", (d) => {
    try {
      const m = JSON.parse(d);
      if (m.type === "ticker" && m.price) { btc = { ...btc, spot: Number(m.price), source: "Coinbase live", ts: Date.now() }; btcDirty = true; }
    } catch {}
  });
  ws.on("close", () => setTimeout(startBtcWs, 2000));
  ws.on("error", () => ws.close());
}
setInterval(() => { if (btcDirty) { btcDirty = false; broadcast("btc", btc); } }, 100);
setInterval(() => { if (pending.size) { broadcast("mk", [...pending.values()]); pending.clear(); } }, 250);

// Public REST fast-poll of the hot Bitcoin series (about once a second, no key needed)
async function hotPoll() {
  for (;;) {
    try {
      const j = await getJson(BASE + "/markets?series_ticker=KXBTCD&status=open&limit=1000");
      for (const m of j.markets || []) applyQuote(m.ticker, cents(m.yes_ask_dollars), cents(m.no_ask_dollars));
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// Optional: Kalshi authenticated WebSocket for every market. Needs an RSA key (docs only describe RSA-PSS signing).
const kws = { status: "off", samples: [], count: 0 };
export function kalshiSignature(pem, ts) {
  return crypto.sign("sha256", Buffer.from(ts + "GET" + "/trade-api/ws/v2"), { key: pem, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }).toString("base64");
}
const dollarsToCents = (v) => (v === undefined || v === null ? NaN : Math.round(Number(v) * 100));
function startKalshiWs(keyId, pem) {
  const ts = String(Date.now());
  const ws = new WebSocket("wss://api.elections.kalshi.com/trade-api/ws/v2", {
    headers: { "KALSHI-ACCESS-KEY": keyId, "KALSHI-ACCESS-TIMESTAMP": ts, "KALSHI-ACCESS-SIGNATURE": kalshiSignature(pem, ts) }
  });
  ws.on("open", () => { kws.status = "connected"; ws.send(JSON.stringify({ id: 1, cmd: "subscribe", params: { channels: ["ticker"] } })); });
  ws.on("message", (d) => {
    kws.count++;
    let m; try { m = JSON.parse(d); } catch { return; }
    if (kws.samples.length < 8) kws.samples.push(m);
    const x = m.msg || m;
    const t = x.market_ticker || x.ticker;
    if (!t) return;
    const yes = x.yes_ask_dollars !== undefined ? dollarsToCents(x.yes_ask_dollars) : (x.yes_ask !== undefined ? Number(x.yes_ask) : NaN);
    const no = x.no_ask_dollars !== undefined ? dollarsToCents(x.no_ask_dollars) : (x.no_ask !== undefined ? Number(x.no_ask) : (Number.isFinite(yes) && x.yes_bid_dollars !== undefined ? 100 - dollarsToCents(x.yes_bid_dollars) : NaN));
    applyQuote(t, yes, no);
  });
  ws.on("close", (code) => { kws.status = "closed " + code; setTimeout(() => startKalshiWs(keyId, pem), 3000); });
  ws.on("error", (e) => { kws.status = "error " + e.message; ws.close(); });
}
app.get("/api/calibration", (_req, res) => res.json(cal.summary()));
app.get("/api/daytrade", (_req, res) => res.json(bt.snapshot()));
app.post("/api/daytrade/add", express.json(), async (req, res) => { try { res.json(await bt.addSymbol(req.body?.sym, req.body?.cls)); } catch (e) { res.status(400).json({ error: String(e.message || e) }); } });
app.post("/api/daytrade/remove", express.json(), (req, res) => res.json({ ok: bt.removeSymbol(String(req.body?.sym || "")) }));
app.get("/api/daytrade/live", (_req, res) => res.json(bt.liveSnapshot()));
app.get("/api/calibration/debug", (_req, res) => res.json({ state: cal.state }));
app.get("/api/ws-status", (_req, res) => res.json({ kalshiWs: kws.status, messages: kws.count, samples: kws.samples, clients: clients.size }));

app.use(express.static("public"));
const port = process.env.PORT || 3000;
if (process.argv[1]?.endsWith("server.js")) { app.listen(port, () => console.log("Listening on " + port)); loop(); btcLoop(); startBtcWs(); hotPoll();
  setTimeout(() => { cal.run(); setInterval(() => cal.run(), 6 * 3600 * 1000); }, 20000);
  setTimeout(() => { bt.run(); setInterval(() => bt.run(), 3600 * 1000); }, 5000);
  let liveBusy = false; const liveTick = async () => { if (liveBusy || bt.state.status !== "done") return; liveBusy = true; try { await bt.refreshLive(); } catch {} bt.live.running = false; liveBusy = false; };
  setInterval(liveTick, 60 * 1000); setInterval(() => { if (bt.state.status === "done" && !bt.live.updated) liveTick(); }, 3000);
  if (process.env.KALSHI_API_KEY_ID && process.env.KALSHI_PRIVATE_KEY) startKalshiWs(process.env.KALSHI_API_KEY_ID, process.env.KALSHI_PRIVATE_KEY.replace(/\\n/g, "\n")); }
