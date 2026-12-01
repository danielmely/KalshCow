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

export async function run({ target = 3000, perSeries = 25, budgetMs = 25 * 60 * 1000 } = {}) {
  if (state.status === "running") return;
  Object.assign(state, { status: "running", sampled: 0, used: 0, skipped: 0, seriesDone: 0, seriesTotal: 0, started: Date.now(), error: null, warn: null, debug: [] });
  resetTable();
  try {
    // Walk series round-robin across categories (the unfiltered market list starts with
    // thousands of combo markets), fetching each series' settled markets directly.
    const sj = await getJson(BASE + "/series");
    const groups = new Map();
    for (const s of sj.series || []) {
      if (!s.ticker || s.ticker.startsWith("KXMVE")) continue;
      const cat = s.category || "Other";
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(s.ticker);
    }
    for (const arr of groups.values()) for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    const order = [];
    for (let k = 0, more = true; more; k++) { more = false; for (const [cat, arr] of groups) if (k < arr.length) { order.push([cat, arr[k]]); more = true; } }
    state.seriesTotal = order.length;

    const queue = [];
    let producing = true;
    const worker = async () => {
      for (;;) {
        const m = queue.shift();
        if (!m) { if (!producing) return; await sleep(200); continue; }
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
        } catch (e) { state.skipped++; state.warn = String(e.message || e).slice(0, 300); }
        await sleep(100);
      }
    };
    const workers = [worker(), worker(), worker()];

    for (const [cat, ticker] of order) {
      if (Date.now() - state.started > budgetMs || state.used + state.skipped >= target) break;
      while (queue.length > 150) await sleep(300);
      try {
        const u = new URL(BASE + "/historical/markets");
        u.searchParams.set("series_ticker", ticker);
        u.searchParams.set("limit", "60");
        const j = await getJson(u.toString());
        let n = 0;
        for (const m of j.markets || []) {
          if (n >= perSeries) break;
          if (m.result !== "yes" && m.result !== "no") continue;
          if (!m.close_time) continue;
          queue.push({ ticker: m.ticker, won: m.result === "yes", close: Date.parse(m.close_time) / 1000, cat });
          n++; state.sampled++;
        }
      } catch (e) {
        state.warn = String(e.message || e).slice(0, 300);
        if (state.seriesDone >= 15 && state.sampled === 0) throw e; // nothing works: surface the error
      }
      state.seriesDone++;
      await sleep(80);
    }
    producing = false;
    await Promise.all(workers);
    state.status = "done";
  } catch (e) {
    state.status = "error"; state.error = String(e.message || e);
  }
  state.finished = Date.now();
}
