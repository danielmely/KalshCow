import express from "express";
import * as hist from "./history.js";
import * as strat from "./strategy.js";

const app = express();
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const HEADERS = { "User-Agent": "KalshCow/1.0", Accept: "application/json" };
const cents = (s) => { const v = Number(s); return Number.isFinite(v) ? Math.round(v * 100) : null; };

// ---- Live Kalshi markets (public, no key): used only to show bets that fit the strategy right now ----
export function flatten(events) {
  const out = [];
  for (const ev of events) for (const m of ev.markets || []) {
    if (m.status !== "active") continue;
    const yes = cents(m.yes_ask_dollars), no = cents(m.no_ask_dollars);
    if (yes === null || no === null || yes <= 0 || yes >= 100 || no <= 0 || no >= 100) continue;
    out.push({ category: ev.category || "Other", event: ev.title || ev.event_ticker, ticker: m.ticker, title: m.title || m.yes_sub_title || m.ticker, yes, no, vol24: Number(m.volume_24h_fp) || 0, close: m.close_time || null, stype: m.strike_type || null, floor: m.floor_strike ?? null, cap: m.cap_strike ?? null });
  }
  return out;
}
let live = { ts: 0, markets: [], done: false, err: null };
let cryptoSeries = [], seriesAt = 0;
async function crawlOnce() {
  if (!cryptoSeries.length || Date.now() - seriesAt > 6 * 3600 * 1000) {
    const sj = await getJson(BASE + "/series?category=" + hist.CATEGORY);
    cryptoSeries = (sj.series || []).filter((x) => x.ticker && hist.FREQS.has(x.frequency)).map((x) => x.ticker);
    seriesAt = Date.now();
  }
  const all = []; let i = 0, fails = 0;
  const worker = async () => {
    while (i < cryptoSeries.length) {
      const t = cryptoSeries[i++];
      try {
        const u = new URL(BASE + "/events");
        u.searchParams.set("series_ticker", t); u.searchParams.set("status", "open"); u.searchParams.set("with_nested_markets", "true"); u.searchParams.set("limit", "50");
        const j = await getJson(u.toString());
        for (const ev of j.events || []) ev.category = hist.CATEGORY;
        all.push(...flatten(j.events || []));
      } catch { fails++; }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (!all.length && fails) throw new Error("Kalshi unreachable (" + fails + " series failed)");
  live = { ts: Date.now(), markets: all, done: true, err: null };
}
async function crawlLoop() {
  for (;;) {
    try { await crawlOnce(); } catch (e) { live.err = String(e.message || e); console.error("crawl failed:", live.err); }
    await new Promise((r) => setTimeout(r, 15000));
  }
}

// ---- Bitcoin spot + volatility from Coinbase, an independent check on crypto bets ----
let btc = { spot: null, vol: 0.5, volSource: "assumed 50%", ts: 0 };
async function getJson(url) { const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(10000) }); if (!r.ok) throw new Error(url + " " + r.status); return r.json(); }
async function btcLoop() {
  let lastVol = 0;
  for (;;) {
    try { const s = Number((await getJson("https://api.coinbase.com/v2/prices/BTC-USD/spot")).data.amount); if (s > 0) btc = { ...btc, spot: s, ts: Date.now() }; } catch {}
    if (Date.now() - lastVol > 300000) {
      try {
        const c = (await getJson("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=3600")).map((x) => x[4]).reverse();
        const rets = []; for (let i = 1; i < c.length; i++) rets.push(Math.log(c[i] / c[i - 1]));
        const mean = rets.reduce((a, b) => a + b, 0) / rets.length, sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1)), ann = sd * Math.sqrt(24 * 365);
        if (ann > 0.05 && ann < 5) { btc = { ...btc, vol: ann, volSource: "Coinbase, last " + rets.length + " hours" }; lastVol = Date.now(); }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
}

// ---- API ----
const asNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };
export function strategyFor(query, { samples = hist.getSamples(), markets = live.markets, btcInfo = btc, now = Date.now() } = {}) {
  const money = asNum(query.money), hours = Math.round(asNum(query.hours)), cat = hist.CATEGORY;
  if (!(money >= 1 && money <= 1e7)) return { error: "Enter an amount between $1 and $10,000,000." };
  if (!(hours >= 1 && hours <= 72)) return { error: "Pick between 1 and 72 hours left." };
  const rec = strat.recommend(samples, { hours, cat });
  if (!rec.ok) return { money, hours, rec };
  const stake = money * rec.fraction;
  const picks = strat.matchLive(markets, rec, { stake, btc: btcInfo.spot ? btcInfo : null, now });
  const oneContract = rec.tier === "none" ? null : (() => { const mid = (rec.band[0] + rec.band[1]) / 2 + strat.SLIP; return (mid + strat.feeC(mid)) / 100; })();
  return { money, hours, cat, rec, stake, tooSmall: oneContract !== null && stake > 0 && stake < oneContract, picks };
}
app.get("/api/strategy", (req, res) => {
  const out = strategyFor(req.query);
  if (out.error) return res.status(400).json(out);
  res.json({ ...out, progress: progress() });
});
function progress() {
  const s = hist.state;
  return { status: s.status, used: s.used, sampled: s.sampled, seriesDone: s.seriesDone, seriesTotal: s.seriesTotal, total: hist.getSamples().length, finished: s.finished, error: s.error, warn: s.warn, liveMarkets: live.markets.length, liveTs: live.ts, liveDone: live.done, btc: btc.spot ? { spot: btc.spot, vol: btc.vol, volSource: btc.volSource } : null };
}
app.get("/api/status", (_req, res) => res.json({ ...progress() }));
app.use(express.static("public"));

// ---- Boot ----
export { app };
if (process.argv[1]?.endsWith("server.js")) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log("KalshCow on " + PORT));
  const loaded = hist.load();
  console.log("history from disk:", loaded);
  const stale = !hist.state.finished || Date.now() - hist.state.finished > 12 * 3600 * 1000;
  if (stale) setTimeout(() => hist.run(), 3000);
  setInterval(() => hist.run(), 12 * 3600 * 1000);
  crawlLoop(); btcLoop();
}
