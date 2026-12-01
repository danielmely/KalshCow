// Builds a calibration table from Kalshi's settled-market history:
// "when YES was priced in this band H hours before close, how often did it win?"
// Uses only public endpoints. The candlestick response shape is validated at
// runtime; anything unrecognised is skipped and reported via /api/calibration/debug.
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const HEADERS = { "User-Agent": "KalshCow/0.3", Accept: "application/json" };
export const HORIZONS = [1, 6, 24];
export const BUCKET = 5; // cents per bucket

export const state = { status: "idle", sampled: 0, used: 0, skipped: 0, started: 0, finished: 0, error: null, debug: [] };
let table = new Map(); // `${cat}|${h}|${bucket}` -> { n, w }

const num = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

export function candlePrice(c) {
  const p = c && c.price ? c.price : {};
  let v = num(p.close_dollars) ?? num(p.close);
  if (v === null && c) {
    // no trades that hour: use the quote midpoint if both sides are real quotes
    const b = num(c.yes_bid?.close_dollars) ?? num(c.yes_bid?.close), a = num(c.yes_ask?.close_dollars) ?? num(c.yes_ask?.close);
    if (b !== null && a !== null && b > 0 && a < 1 && a >= b) v = (a + b) / 2;
  }
  if (v === null) return null;
  if (v > 1) v = v / 100; // cents
  return v > 0 && v < 1 ? v : null;
}

// last valid candle price at or before tsSec
export function priceAt(candles, tsSec) {
  let best = null, bestTs = -1;
  for (const c of candles) {
    const t = num(c.end_period_ts);
    if (t === null || t > tsSec || t <= bestTs) continue;
    const p = candlePrice(c);
    if (p !== null) { best = p; bestTs = t; }
  }
  return best;
}

export function bucketOf(price) { return Math.min(100 / BUCKET - 1, Math.floor((price * 100) / BUCKET)); }
export function wilson(w, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = w / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [(c - m) / d, (c + m) / d];
}
export function add(cat, h, price, won) {
  for (const k of [cat, "ALL"]) {
    const key = `${k}|${h}|${bucketOf(price)}`;
    const e = table.get(key) || { n: 0, w: 0 };
    e.n++; if (won) e.w++;
    table.set(key, e);
  }
}
export function summary() {
  const rows = [];
  for (const [k, v] of table) { const [cat, h, b] = k.split("|"); rows.push({ cat, h: +h, b: +b, n: v.n, w: v.w }); }
  return { state, bucket: BUCKET, rows };
}
export function resetTable() { table = new Map(); }

async function getJson(url, keepDebug) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(45000) });
      const text = await r.text();
      if (keepDebug && state.debug.length < 3) state.debug.push({ url, status: r.status, body: text.slice(0, 1500) });
      if (r.status === 429 || r.status >= 500) { last = new Error("HTTP " + r.status + " " + url); await sleep(1500 * (attempt + 1)); continue; }
      if (!r.ok) { const e = new Error("HTTP " + r.status + " " + url + " " + text.slice(0, 200)); e.status = r.status; throw e; }
      return JSON.parse(text);
    } catch (e) {
      if (e.status) throw e;
      last = new Error((e.name === "TimeoutError" ? "timeout " : "network error: " + (e.cause?.code || e.message) + " ") + url);
      await sleep(1500 * (attempt + 1));
    }
  }
  throw last;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function run({ target = 1500, perSeries = 40 } = {}) {
  if (state.status === "running") return;
  Object.assign(state, { status: "running", sampled: 0, used: 0, skipped: 0, started: Date.now(), error: null, warn: null, debug: [] });
  resetTable();
  try {
    const catOf = new Map();
    try {
      const sj = await getJson(BASE + "/series");
      for (const s of sj.series || []) catOf.set(s.ticker, s.category || "Other");
    } catch (e) { state.warn = "category lookup failed, using all-categories only: " + e.message; }

    const picked = [], perCount = new Map();
    let cursor = "", pageSize = 1000;
    for (let page = 0; page < 200 && picked.length < target; page++) {
      const u = new URL(BASE + "/historical/markets");
      u.searchParams.set("limit", String(pageSize));
      if (cursor) u.searchParams.set("cursor", cursor);
      let j;
      try { j = await getJson(u.toString()); }
      catch (e) { if (e.status === 400 && pageSize > 100) { pageSize = 100; page--; continue; } throw e; }
      for (const m of j.markets || []) {
        if ((m.ticker || "").startsWith("KXMVE")) continue;
        if (m.result !== "yes" && m.result !== "no") continue;
        if (!m.close_time) continue;
        const series = (m.event_ticker || m.ticker).split("-")[0];
        const n = perCount.get(series) || 0;
        if (n >= perSeries) continue;
        perCount.set(series, n + 1);
        picked.push({ ticker: m.ticker, won: m.result === "yes", close: Date.parse(m.close_time) / 1000, cat: catOf.get(series) || "Other" });
        if (picked.length >= target) break;
      }
      cursor = j.cursor;
      if (!cursor) break;
    }
    state.sampled = picked.length;

    let idx = 0;
    const worker = async () => {
      while (idx < picked.length) {
        const m = picked[idx++];
        try {
          const u = new URL(BASE + "/historical/markets/" + encodeURIComponent(m.ticker) + "/candlesticks");
          u.searchParams.set("start_ts", String(Math.floor(m.close - 3 * 86400)));
          u.searchParams.set("end_ts", String(Math.floor(m.close)));
          u.searchParams.set("period_interval", "60");
          const j = await getJson(u.toString(), true);
          const candles = j.candlesticks || [];
          let got = false;
          for (const h of HORIZONS) {
            const p = priceAt(candles, m.close - h * 3600);
            if (p !== null) { add(m.cat, h, p, m.won); got = true; }
          }
          got ? state.used++ : state.skipped++;
        } catch { state.skipped++; }
        await sleep(150);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    state.status = "done";
  } catch (e) {
    state.status = "error"; state.error = String(e.message || e);
  }
  state.finished = Date.now();
}
