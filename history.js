// Collects Kalshi's settled-market history for the strategy engine.
// For every settled market we keep: category, close time, result, and the YES price (in cents)
// at each whole hour before close, for the final 72 hours. Only public endpoints, no keys.
// A price is only recorded if the market actually traded within the previous 3 hours, so every
// recorded price is one a person could realistically have traded at.
import fs from "fs";
import path from "path";
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const HEADERS = { "User-Agent": "KalshCow/1.0", Accept: "application/json" };
export const MAX_H = 72, MISSING = 255, MAX_AGE_H = 3;
export const CATEGORY = "Crypto", FREQS = new Set(["hourly", "daily", "weekly"]);
const FILE = path.join(process.env.DATA_DIR || "./data", "history.json");

export const state = { status: "idle", sampled: 0, used: 0, skipped: 0, seriesDone: 0, seriesTotal: 0, started: 0, finished: 0, error: null, warn: null };
let samples = []; // { cat, close (sec), won (bool), p: Uint8Array(MAX_H+1) }
export const getSamples = () => samples;
export const setSamples = (s) => { samples = s; };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

export function candlePrice(c) {
  const p = c && c.price ? c.price : {};
  let v = num(p.close_dollars) ?? num(p.close);
  if (v === null && c) { // no trades that hour: only trust a real two-sided quote
    const b = num(c.yes_bid?.close_dollars) ?? num(c.yes_bid?.close), a = num(c.yes_ask?.close_dollars) ?? num(c.yes_ask?.close);
    if (b !== null && a !== null && b > 0 && a < 1 && a >= b) v = (a + b) / 2;
  }
  if (v === null) return null;
  if (v > 1) v /= 100;
  return v > 0 && v < 1 ? v : null;
}

// Build the 73-slot path: slot k = YES price in cents k hours before close (255 = no recent trade).
export function buildPath(candles, closeSec) {
  const pts = [];
  for (const c of candles) { const t = num(c.end_period_ts), p = candlePrice(c); if (t !== null && p !== null) pts.push([t, p]); }
  pts.sort((a, b) => a[0] - b[0]);
  const out = new Uint8Array(MAX_H + 1).fill(MISSING);
  let valid = 0;
  for (let k = 0; k <= MAX_H; k++) {
    const T = closeSec - k * 3600; let best = null;
    for (let i = pts.length - 1; i >= 0; i--) { if (pts[i][0] <= T) { if (T - pts[i][0] <= MAX_AGE_H * 3600) best = pts[i][1]; break; } }
    if (best !== null) { const c = Math.round(best * 100); if (c >= 1 && c <= 99) { out[k] = c; valid++; } }
  }
  return { path: out, valid };
}

async function getJson(url) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(45000) });
      const text = await r.text();
      if (r.status === 429 || r.status >= 500) { last = new Error("HTTP " + r.status); await sleep(1500 * (attempt + 1)); continue; }
      if (!r.ok) { const e = new Error("HTTP " + r.status + " " + text.slice(0, 160)); e.status = r.status; throw e; }
      return JSON.parse(text);
    } catch (e) { if (e.status) throw e; last = new Error(e.name === "TimeoutError" ? "timeout" : "network error: " + (e.cause?.code || e.message)); await sleep(1500 * (attempt + 1)); }
  }
  throw last;
}

export const feeds = { getJson }; // overridable in tests

export function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify({ v: 2, at: Date.now(), s: samples.map((x) => [x.cat, x.close, x.won ? 1 : 0, Buffer.from(x.p).toString("base64"), x.ev || null]) }));
  } catch {}
}
export function load() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (j.v !== 2 || !Array.isArray(j.s)) return 0;
    samples = j.s.map(([cat, close, won, b64, ev]) => ({ cat, close, won: !!won, ev, p: new Uint8Array(Buffer.from(b64, "base64")) })).filter((x) => x.p.length === MAX_H + 1 && x.cat === CATEGORY);
    state.used = samples.length; state.finished = j.at; state.status = samples.length ? "done" : "idle";
    return samples.length;
  } catch { return 0; }
}

export async function run({ target = 6000, perSeries = 150, perEvent = 8, budgetMs = 30 * 60 * 1000, workersN = 3 } = {}) {
  if (state.status === "running") return;
  const fresh = samples.length === 0; // first run publishes progressively; later runs swap at the end
  const next = fresh ? samples : [];
  Object.assign(state, { status: "running", sampled: 0, used: 0, skipped: 0, seriesDone: 0, seriesTotal: 0, started: Date.now(), error: null, warn: null });
  try {
    // Crypto only, and only series that trade on short horizons (15-minute markets are too short to matter here).
    const sj = await feeds.getJson(BASE + "/series?category=" + CATEGORY);
    const order = (sj.series || []).filter((x) => x.ticker && FREQS.has(x.frequency)).map((x) => [CATEGORY, x.ticker]);
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    state.seriesTotal = order.length;

    const queue = []; let producing = true;
    const worker = async () => {
      for (;;) {
        const m = queue.shift();
        if (!m) { if (!producing) return; await sleep(200); continue; }
        try {
          const u = new URL(BASE + "/historical/markets/" + encodeURIComponent(m.ticker) + "/candlesticks");
          u.searchParams.set("start_ts", String(Math.floor(m.close - (MAX_H + MAX_AGE_H + 1) * 3600)));
          u.searchParams.set("end_ts", String(Math.floor(m.close)));
          u.searchParams.set("period_interval", "60");
          const j = await feeds.getJson(u.toString());
          const { path: p, valid } = buildPath(j.candlesticks || [], m.close);
          if (valid >= 1) { next.push({ cat: m.cat, close: m.close, won: m.won, ev: m.ev, p }); state.used++; } else state.skipped++;
        } catch (e) { state.skipped++; state.warn = String(e.message || e).slice(0, 200); }
        await sleep(100);
      }
    };
    const workers = Array.from({ length: workersN }, worker);

    for (const [cat, ticker] of order) {
      if (Date.now() - state.started > budgetMs || state.used + state.skipped >= target) break;
      while (queue.length > 150) await sleep(300);
      try {
        const u = new URL(BASE + "/historical/markets");
        u.searchParams.set("series_ticker", ticker); u.searchParams.set("limit", "300");
        const j = await feeds.getJson(u.toString());
        // markets in one event share the same outcome driver, so take only the most traded few per event
        const byEv = new Map();
        for (const m of j.markets || []) {
          if (m.result !== "yes" && m.result !== "no") continue;
          if (!m.close_time || !(num(m.volume_fp) > 0 || num(m.volume) > 0)) continue;
          const ev = m.event_ticker || m.close_time; if (!byEv.has(ev)) byEv.set(ev, []);
          byEv.get(ev).push(m);
        }
        let n = 0;
        for (const [ev, ms] of byEv) {
          ms.sort((x, y) => (num(y.volume_fp) || 0) - (num(x.volume_fp) || 0));
          for (const m of ms.slice(0, perEvent)) {
            if (n >= perSeries) break;
            queue.push({ ticker: m.ticker, won: m.result === "yes", close: Date.parse(m.close_time) / 1000, cat, ev }); n++; state.sampled++;
          }
        }
      } catch (e) {
        state.warn = String(e.message || e).slice(0, 200);
        if (state.seriesDone >= 15 && state.sampled === 0) throw e;
      }
      state.seriesDone++; await sleep(80);
    }
    producing = false; await Promise.all(workers);
    if (!fresh) { if (next.length) samples = next; }
    state.status = "done"; state.finished = Date.now();
    if (samples.length) save();
  } catch (e) {
    state.status = samples.length ? "done" : "error"; state.error = String(e.message || e);
  }
}

export function summary() {
  const cats = {}; for (const s of samples) cats[s.cat] = (cats[s.cat] || 0) + 1;
  return { state, total: samples.length, categories: cats };
}
