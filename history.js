// Collects Kalshi's settled-market history for the strategy engine.
// For every settled market we keep: category, close time, result, and the YES price (in cents)
// at each whole minute before close, for the final 15 minutes (Kalshi's 15-minute crypto markets). Only public endpoints, no keys.
// A price is only recorded if the market actually traded within the previous 3 minutes, so every
// recorded price is one a person could realistically have traded at.
import fs from "fs";
import path from "path";
const BASE = "https://external-api.kalshi.com/trade-api/v2";
const HEADERS = { "User-Agent": "KalshCow/1.0", Accept: "application/json" };
export const MAX_H = 15, MISSING = 255, MAX_AGE_H = 3; // MAX_H = minutes of path kept, MAX_AGE_H = minutes a price may be carried forward
export const CATEGORY = "Crypto", FREQS = new Set(["fifteen_min"]);
export const B_LEN = 31; // Bitcoin prices kept per market: slot k = BTC price k minutes before close (0 = unknown)
const FILE = path.join(process.env.DATA_DIR || "./data", "history.json");

export const state = { status: "idle", sampled: 0, used: 0, skipped: 0, seriesDone: 0, seriesTotal: 0, started: 0, finished: 0, error: null, warn: null };
let samples = []; // { cat, close (sec), won (bool), p: Uint8Array(MAX_H+1), tg (target price), b: Float32Array(B_LEN) }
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

// Build the 16-slot path: slot k = YES price in cents k minutes before close (255 = no recent trade).
export function buildPath(candles, closeSec) {
  const pts = [];
  for (const c of candles) { const t = num(c.end_period_ts), p = candlePrice(c); if (t !== null && p !== null) pts.push([t, p]); }
  pts.sort((a, b) => a[0] - b[0]);
  const out = new Uint8Array(MAX_H + 1).fill(MISSING);
  let valid = 0;
  for (let k = 0; k <= MAX_H; k++) {
    const T = closeSec - k * 60; let best = null;
    for (let i = pts.length - 1; i >= 0; i--) { if (pts[i][0] <= T) { if (T - pts[i][0] <= MAX_AGE_H * 60) best = pts[i][1]; break; } }
    if (best !== null) { const c = Math.round(best * 100); if (c >= 1 && c <= 99) { out[k] = c; valid++; } }
  }
  return { path: out, valid };
}

// Bitcoin 1-minute closes from Coinbase (public), used to measure how far BTC was from the target.
export async function fetchBtcMinutes(fromSec, toSec) {
  const map = new Map(); // candle start (sec) -> close
  for (let a = Math.floor(fromSec / 60) * 60; a < toSec; a += 290 * 60) {
    const b = Math.min(a + 290 * 60, Math.ceil(toSec / 60) * 60);
    const u = "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&start=" + new Date(a * 1000).toISOString() + "&end=" + new Date(b * 1000).toISOString();
    try { const rows = await feeds.getJson(u); for (const r of rows) if (Array.isArray(r) && r[4] > 0) map.set(Number(r[0]), Number(r[4])); } catch (e) { state.warn = "Bitcoin history: " + String(e.message || e).slice(0, 120); }
    await sleep(150);
  }
  return map;
}
// Kalshi's own index (BRTI), one reading per minute, saved as the app runs. Used in place of Coinbase wherever we have it.
const BRFILE = path.join(process.env.DATA_DIR || "./data", "brti.json");
export const brtiMin = new Map(); // minute start (sec) -> last BRTI price seen in that minute
let btcBias = 0; // Coinbase minus BRTI, dollars (measured live); removed from Coinbase-only minutes
export const setBtcBias = (x) => { if (Number.isFinite(x)) btcBias = x; };
let curMin = 0, curVal = 0;
export function noteBrti(p, tMs = Date.now()) {
  const m = Math.floor(tMs / 60000) * 60;
  if (curMin && m !== curMin && curVal > 0) { brtiMin.set(curMin, curVal); if (brtiMin.size > 5000) { const keys = [...brtiMin.keys()].sort((a, b) => a - b); for (const k of keys.slice(0, brtiMin.size - 4500)) brtiMin.delete(k); } }
  curMin = m; curVal = p;
}
export function saveBrti() { try { fs.mkdirSync(path.dirname(BRFILE), { recursive: true }); fs.writeFileSync(BRFILE, JSON.stringify([...brtiMin])); } catch {} }
export function loadBrti() { try { for (const [k, v] of JSON.parse(fs.readFileSync(BRFILE, "utf8"))) brtiMin.set(k, v); } catch {} return brtiMin.size; }
export function buildBtc(map, closeSec) {
  const b = new Float32Array(B_LEN); let n = 0;
  for (let k = 0; k < B_LEN; k++) { const t = closeSec - k * 60 - 60, br = brtiMin.get(t), v = br > 0 ? br : map.get(t) > 0 ? map.get(t) - btcBias : 0; if (v > 0) { b[k] = v; n++; } }
  return n >= 20 && b[1] > 0 && b[2] > 0 ? b : null;
}

// Shared pacing for every request to Kalshi: slows down when it answers 429 (too many requests), speeds back up while things go well.
let paceMs = 150;
const slower = () => { paceMs = Math.min(2500, paceMs * 2); }, faster = () => { paceMs = Math.max(150, Math.round(paceMs * 0.92)); };
export const _pace = () => paceMs;
async function getJson(url) {
  let last;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(45000) });
      const text = await r.text();
      if (r.status === 429 || r.status >= 500) { last = new Error("HTTP " + r.status); if (r.status === 429) slower(); const ra = Number(r.headers.get("retry-after")); await sleep(Math.min(15000, ra > 0 ? ra * 1000 : 1500 * 2 ** attempt)); continue; }
      faster();
      if (!r.ok) { const e = new Error("HTTP " + r.status + " " + text.slice(0, 160)); e.status = r.status; throw e; }
      return JSON.parse(text);
    } catch (e) { if (e.status) throw e; last = new Error(e.name === "TimeoutError" ? "timeout" : "network error: " + (e.cause?.code || e.message)); await sleep(1500 * (attempt + 1)); }
  }
  throw last;
}

export const feeds = { getJson }; // overridable in tests

// By default the history lives in memory only: downloaded once when the app starts, kept until it closes, downloaded again on the next start.
// Set HISTORY_PERSIST=1 (and DATA_DIR on a volume) to keep a disk copy between restarts instead.
const PERSIST = process.env.HISTORY_PERSIST === "1";
export function save() {
  if (!PERSIST) return;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify({ v: 4, at: Date.now(), s: samples.map((x) => [x.cat, x.close, x.won ? 1 : 0, Buffer.from(x.p).toString("base64"), x.ev || null, x.tg ?? null, x.b ? Buffer.from(x.b.buffer, x.b.byteOffset, x.b.byteLength).toString("base64") : null]) }));
  } catch {}
}
export function load() {
  if (!PERSIST) return 0;
  try {
    const j = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if ((j.v !== 3 && j.v !== 4) || !Array.isArray(j.s)) return 0;
    samples = j.s.map(([cat, close, won, b64, ev, tg, bb]) => { let b = null; if (bb) { const u = Buffer.from(bb, "base64"); const f = new Float32Array(u.length / 4); for (let i = 0; i < f.length; i++) f[i] = u.readFloatLE(i * 4); if (f.length === B_LEN) b = f; } return { cat, close, won: !!won, ev, tg: tg ?? null, b, p: new Uint8Array(Buffer.from(b64, "base64")) }; }).filter((x) => x.p.length === MAX_H + 1 && x.cat === CATEGORY);
    state.used = samples.length; state.finished = j.at; state.status = samples.length ? "done" : "idle";
    return samples.length;
  } catch { return 0; }
}

export async function run({ target = 6000, perSeries = 150, perEvent = 8, budgetMs = 30 * 60 * 1000, workersN = 3 } = {}) {
  if (state.status === "running") return;
  const fresh = samples.filter((s) => !s.deep).length === 0; // first run publishes progressively; later runs swap at the end
  const next = fresh ? samples : [];
  Object.assign(state, { status: "running", sampled: 0, used: 0, skipped: 0, seriesDone: 0, seriesTotal: 0, started: Date.now(), error: null, warn: null });
  try {
    // Crypto only, and only the 15-minute series.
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
          u.searchParams.set("start_ts", String(Math.floor(m.close - (MAX_H + MAX_AGE_H + 1) * 60)));
          u.searchParams.set("end_ts", String(Math.floor(m.close)));
          u.searchParams.set("period_interval", "1");
          const j = await feeds.getJson(u.toString());
          const { path: p, valid } = buildPath(j.candlesticks || [], m.close);
          if (valid >= 1) { next.push({ cat: m.cat, close: m.close, won: m.won, ev: m.ev, tg: m.tg, b: null, p }); state.used++; if (fresh && state.used % 100 === 0) save(); } else state.skipped++; // keep partial progress across restarts
        } catch (e) { state.skipped++; state.warn = String(e.message || e).slice(0, 200); }
        await sleep(paceMs);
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
        // take the most traded markets per event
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
            queue.push({ ticker: m.ticker, won: m.result === "yes", close: Date.parse(m.close_time) / 1000, cat, ev, tg: num(m.floor_strike) }); n++; state.sampled++;
          }
        }
      } catch (e) {
        state.warn = String(e.message || e).slice(0, 200);
        if (state.seriesDone >= 15 && state.sampled === 0) throw e;
      }
      state.seriesDone++; await sleep(80);
    }
    producing = false; await Promise.all(workers);
    // attach Bitcoin prices so the distance-to-target strategies can be tested
    if (next.length) {
      const lo = Math.min(...next.map((s) => s.close)) - B_LEN * 60 - 120, hi = Math.max(...next.map((s) => s.close)) + 60;
      const map = await fetchBtcMinutes(lo, hi);
      for (const s of next) if (s.tg > 0) s.b = buildBtc(map, s.close);
      state.btcMarkets = next.filter((s) => s.b).length;
    }
    if (!fresh) { if (next.length) samples = next.concat(deepSamples()); } else samples = next.slice(); // new array so cached strategies are recomputed with the Bitcoin data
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

// Deeper history for the bot tester: Bitcoin 15-minute markets going back up to 365 days, a fixed number per day (evenly spaced through the day).
const DEEPFILE = path.join(process.env.DATA_DIR || "./data", "deep.json");
const encS = (x) => [x.close, x.won ? 1 : 0, Buffer.from(x.p).toString("base64"), x.ev || null, x.tg ?? null, Buffer.from(x.b.buffer, x.b.byteOffset, x.b.byteLength).toString("base64")];
const decS = ([close, won, b64, ev, tg, bb]) => { const u = Buffer.from(bb, "base64"), b = new Float32Array(u.length / 4); for (let i = 0; i < b.length; i++) b[i] = u.readFloatLE(i * 4); return { cat: CATEGORY, close, won: !!won, ev, tg, b, p: new Uint8Array(Buffer.from(b64, "base64")), deep: true }; };
const deepSamples = () => samples.filter((s) => s.deep);
export function deepExport() { return { v: 1, days: deep.days, at: deep.finished || Date.now(), s: deepSamples().map(encS) }; }
export function deepImport(j, force = false) {
  try {
    if (!j || !Array.isArray(j.s) || (!force && deepSamples().length)) return 0;
    const rows = j.s.map(decS).filter((x) => x.p.length === MAX_H + 1 && x.b.length === B_LEN && x.close > 0);
    if (!rows.length) return 0;
    const have = new Set(samples.filter((s) => !s.deep).map((s) => s.close));
    samples = samples.filter((s) => !s.deep).concat(rows.filter((x) => !have.has(x.close)));
    Object.assign(deep, { days: Number(j.days) || deep.days, finished: Number(j.at) || Date.now(), status: deep.status === "running" ? "running" : "done" });
    return rows.length;
  } catch { return 0; }
}
export function saveDeep() { try { fs.mkdirSync(path.dirname(DEEPFILE), { recursive: true }); fs.writeFileSync(DEEPFILE, JSON.stringify(deepExport())); } catch {} }
export function loadDeep() { try { return deepImport(JSON.parse(fs.readFileSync(DEEPFILE, "utf8"))); } catch { return 0; } }
export const deepInfo = () => { const d = deepSamples(); return { ...deep, count: d.length, oldest: d.length ? Math.min(...d.map((s) => s.close)) * 1000 : null }; };
export const deep = { status: "idle", days: 0, phase: "", done: 0, total: 0, added: 0, started: 0, finished: 0, error: null };
export async function deepRun(days, perDay = 12) {
  if (deep.status === "running") return false;
  days = Math.max(1, Math.min(365, Math.round(days) || 30));
  Object.assign(deep, { status: "running", days, phase: "Listing past markets", done: 0, total: 0, added: 0, started: Date.now(), finished: 0, error: null });
  try {
    const from = Date.now() / 1000 - days * 86400, have = new Set(samples.filter((s) => !s.deep).map((s) => s.close)), byDay = new Map();
    // Kalshi keeps recent settled markets on the live endpoint and older ones on the historical endpoint, so read both.
    const take = (m, live) => {
      if (m.result !== "yes" && m.result !== "no") return;
      const close = Date.parse(m.close_time) / 1000; if (!(close >= from) || have.has(close) || !(num(m.floor_strike) > 0)) return;
      const d = Math.floor(close / 86400); if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push({ ticker: m.ticker, won: m.result === "yes", close, tg: num(m.floor_strike), ev: m.event_ticker || null, live });
      have.add(close);
    };
    const pageAll = async (path, params, live) => {
      let cursor = "", pages = 0;
      do {
        const u = new URL(BASE + path); for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v); u.searchParams.set("limit", "1000"); if (cursor) u.searchParams.set("cursor", cursor);
        const j = await feeds.getJson(u.toString());
        for (const m of j.markets || []) take(m, live);
        cursor = j.cursor || ""; pages++; deep.phase = "Listing past markets (" + (live ? "recent " : "older ") + pages + ")";
      } while (cursor && pages < 80);
    };
    try { await pageAll("/markets", { series_ticker: "KXBTC15M", status: "settled", min_close_ts: String(Math.floor(from)) }, true); } catch (e) { deep.warn = "recent markets: " + String(e.message || e).slice(0, 120); }
    try { await pageAll("/historical/markets", { series_ticker: "KXBTC15M" }, false); } catch (e) { deep.warn = "older markets: " + String(e.message || e).slice(0, 120); if (!byDay.size) throw e; }
    const queue = [];
    for (const arr of byDay.values()) { arr.sort((a, b) => a.close - b.close); const n = Math.min(perDay, arr.length); for (let i = 0; i < n; i++) queue.push(arr[Math.floor(((i + 0.5) * arr.length) / n)]); }
    deep.total = queue.length; deep.phase = "Reading prices"; const fresh = [];
    const worker = async () => { for (;;) { const m = queue.shift(); if (!m) return;
      try {
        const u = new URL(BASE + (m.live ? "/series/KXBTC15M/markets/" : "/historical/markets/") + encodeURIComponent(m.ticker) + "/candlesticks");
        u.searchParams.set("start_ts", String(Math.floor(m.close - (MAX_H + MAX_AGE_H + 1) * 60))); u.searchParams.set("end_ts", String(Math.floor(m.close))); u.searchParams.set("period_interval", "1");
        let j; try { j = await feeds.getJson(u.toString()); } catch (e) { if (e.status === 404 || e.status === 400) { u.pathname = u.pathname.replace(m.live ? "/series/KXBTC15M/markets/" : "/historical/markets/", m.live ? "/historical/markets/" : "/series/KXBTC15M/markets/"); j = await feeds.getJson(u.toString()); } else throw e; }
        const { path: p, valid } = buildPath(j.candlesticks || [], m.close);
        if (valid >= 1) fresh.push({ cat: CATEGORY, close: m.close, won: m.won, ev: m.ev, tg: m.tg, b: null, p, deep: true });
      } catch (e) { deep.warn = String(e.message || e).slice(0, 160); }
      deep.done++; await sleep(paceMs); } };
    await Promise.all(Array.from({ length: 3 }, worker));
    if (fresh.length) {
      deep.phase = "Reading Bitcoin prices";
      const lo = Math.min(...fresh.map((s) => s.close)) - B_LEN * 60 - 120, hi = Math.max(...fresh.map((s) => s.close)) + 60, map = await fetchBtcMinutes(lo, hi);
      for (const s of fresh) s.b = buildBtc(map, s.close);
      const ok = fresh.filter((s) => s.b); samples = samples.filter((s) => !s.deep).concat(ok); deep.added = ok.length; saveDeep();
    }
    deep.status = "done"; deep.finished = Date.now();
  } catch (e) { deep.status = "error"; deep.error = String(e.message || e).slice(0, 200); }
  return true;
}
