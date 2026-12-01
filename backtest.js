// Day-trading backtester for crypto and stocks, on demand for one market + time frame.
// Rules: signal on a bar's close -> enter at the NEXT bar's open (no lookahead);
// stops/targets are checked against each bar's high/low (stop wins if both hit);
// every position is flat by the end of its trading day; costs are charged per side.
const HEADERS = { "User-Agent": "Mozilla/5.0 (compatible; KalshCow/0.5)", Accept: "application/json" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));

export const CRYPTO = ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD", "DOGE-USD", "ADA-USD", "AVAX-USD", "LINK-USD"];
export const STOCKS = ["SPY", "QQQ", "AAPL", "MSFT", "NVDA", "TSLA", "AMD", "AMZN", "META", "GOOGL"];
export const COST = { crypto: 0.001, stocks: 0.0002 }; // per side, as a fraction (0.10% / 0.02%)
// Each time frame is built from the finest candles the free feeds offer (1/5/15/60 min) and merged up when needed.
// History depth shrinks for fast frames because the feeds only keep a few days of 1-minute bars.
export const TFS = [
  { id: "3m", min: 3, src: 1, k: 3, days: { crypto: 5, stocks: 5 } },
  { id: "5m", min: 5, src: 5, k: 1, days: { crypto: 14, stocks: 30 } },
  { id: "10m", min: 10, src: 5, k: 2, days: { crypto: 14, stocks: 30 } },
  { id: "15m", min: 15, src: 15, k: 1, days: { crypto: 60, stocks: 60 } },
  { id: "30m", min: 30, src: 15, k: 2, days: { crypto: 60, stocks: 60 } },
  { id: "45m", min: 45, src: 15, k: 3, days: { crypto: 60, stocks: 60 } },
  { id: "1h", min: 60, src: 60, k: 1, days: { crypto: 120, stocks: 120 } }
];

// ---------------- data feeds (public, no keys) ----------------
async function getJson(url) {
  let last;
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
      const text = await r.text();
      if (r.status === 429 || r.status >= 500) { last = new Error("HTTP " + r.status); await sleep(1500 * (a + 1)); continue; }
      if (!r.ok) throw Object.assign(new Error("HTTP " + r.status + " " + text.slice(0, 120)), { final: true });
      return JSON.parse(text);
    } catch (e) {
      if (e.final) throw e;
      last = e; await sleep(1500 * (a + 1));
    }
  }
  throw last;
}

// Coinbase Exchange candles: [time, low, high, open, close, volume], max 300 per call.
async function cbRange(product, gran, startSec, endSec) {
  const rows = await getJson(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=${gran}&start=${new Date(startSec * 1000).toISOString()}&end=${new Date(endSec * 1000).toISOString()}`);
  if (!Array.isArray(rows)) throw new Error("unexpected Coinbase response");
  return rows.filter((r) => Array.isArray(r) && r.length >= 6).map((r) => ({ t: r[0], o: +r[3], h: +r[2], l: +r[1], c: +r[4], v: +r[5] }));
}
export async function fetchCrypto(product, days, srcMin, onPage = () => {}) {
  const gran = srcMin * 60, end = Math.floor(Date.now() / 1000), start = end - days * 86400, step = 300 * gran, out = new Map();
  const pages = Math.ceil((end - start) / step); let n = 0;
  for (let s = start; s < end; s += step) {
    for (const c of await cbRange(product, gran, s, Math.min(s + step, end))) out.set(c.t, c);
    onPage(++n, pages); await sleep(150);
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}
export async function recentCrypto(product, srcMin) {
  const gran = srcMin * 60, end = Math.floor(Date.now() / 1000);
  return cbRange(product, gran, end - 290 * gran, end);
}
// Yahoo chart API (unofficial): regular-session bars.
async function yahoo(symbol, srcMin, range) {
  const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${srcMin}m&range=${range}&includePrePost=false`);
  const r = j?.chart?.result?.[0], q = r?.indicators?.quote?.[0];
  if (!r || !q || !Array.isArray(r.timestamp)) throw new Error(j?.chart?.error?.description || "unexpected Yahoo response");
  const out = [];
  r.timestamp.forEach((t, i) => { const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i]; if ([o, h, l, c].every((x) => x !== null && x !== undefined && Number.isFinite(x))) out.push({ t, o, h, l, c, v: q.volume?.[i] || 0 }); });
  return out;
}
export const fetchStock = (symbol, days, srcMin, onPage = () => {}) => yahoo(symbol, srcMin, days > 60 ? "6mo" : days + "d").then((r) => { onPage(1, 1); return r; });
export const recentStock = (symbol, srcMin) => yahoo(symbol, srcMin, srcMin === 1 ? "1d" : "5d");

const nyFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
export const dayOfCrypto = (t) => Math.floor(t / 86400);
export const dayOfStock = (t) => nyFmt.format(new Date(t * 1000));

// ---------------- indicators ----------------
const NaNs = (n) => new Array(n).fill(NaN);
export function ema(a, n) {
  const out = NaNs(a.length), k = 2 / (n + 1);
  let prev = NaN, seed = 0, cnt = 0;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i])) continue;
    if (cnt < n) { seed += a[i]; cnt++; if (cnt === n) { prev = seed / n; out[i] = prev; } continue; }
    prev = a[i] * k + prev * (1 - k); out[i] = prev;
  }
  return out;
}
export function rsi(c, n = 14) {
  const out = NaNs(c.length); let ag = 0, al = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1], g = Math.max(d, 0), l = Math.max(-d, 0);
    if (i <= n) { ag += g / n; al += l / n; if (i < n) continue; }
    else { ag = (ag * (n - 1) + g) / n; al = (al * (n - 1) + l) / n; }
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}
export function atr(cs, n = 14) {
  const out = NaNs(cs.length); let prev = NaN;
  for (let i = 1; i < cs.length; i++) {
    const tr = Math.max(cs[i].h - cs[i].l, Math.abs(cs[i].h - cs[i - 1].c), Math.abs(cs[i].l - cs[i - 1].c));
    if (i < n) { prev = (Number.isFinite(prev) ? prev : 0) + tr / n; continue; }
    prev = i === n ? prev + tr / n : (prev * (n - 1) + tr) / n; out[i] = prev;
  }
  return out;
}
export function boll(c, n = 20, k = 2) {
  const mid = NaNs(c.length), up = NaNs(c.length), lo = NaNs(c.length);
  for (let i = n - 1; i < c.length; i++) {
    let s = 0; for (let j = i - n + 1; j <= i; j++) s += c[j];
    const m = s / n; let v = 0; for (let j = i - n + 1; j <= i; j++) v += (c[j] - m) ** 2;
    const sd = Math.sqrt(v / n); mid[i] = m; up[i] = m + k * sd; lo[i] = m - k * sd;
  }
  return { mid, up, lo };
}
export function adx(cs, n = 14) {
  const L = cs.length, adxA = NaNs(L), pdi = NaNs(L), mdi = NaNs(L);
  let trS = 0, pS = 0, mS = 0, dxs = [], prevAdx = NaN;
  for (let i = 1; i < L; i++) {
    const up = cs[i].h - cs[i - 1].h, dn = cs[i - 1].l - cs[i].l;
    const pdm = up > dn && up > 0 ? up : 0, mdm = dn > up && dn > 0 ? dn : 0;
    const tr = Math.max(cs[i].h - cs[i].l, Math.abs(cs[i].h - cs[i - 1].c), Math.abs(cs[i].l - cs[i - 1].c));
    if (i <= n) { trS += tr; pS += pdm; mS += mdm; if (i < n) continue; }
    else { trS = trS - trS / n + tr; pS = pS - pS / n + pdm; mS = mS - mS / n + mdm; }
    const p = trS ? (100 * pS) / trS : 0, m = trS ? (100 * mS) / trS : 0;
    pdi[i] = p; mdi[i] = m;
    const dx = p + m ? (100 * Math.abs(p - m)) / (p + m) : 0;
    if (!Number.isFinite(prevAdx)) { dxs.push(dx); if (dxs.length === n) { prevAdx = dxs.reduce((a, b) => a + b, 0) / n; adxA[i] = prevAdx; } }
    else { prevAdx = (prevAdx * (n - 1) + dx) / n; adxA[i] = prevAdx; }
  }
  return { adx: adxA, pdi, mdi };
}
export function supertrend(cs, n = 10, mult = 3) {
  const a = atr(cs, n), L = cs.length, dir = NaNs(L), line = NaNs(L); let fu = NaN, fl = NaN, d = 1;
  for (let i = 0; i < L; i++) {
    if (!Number.isFinite(a[i])) continue;
    const mid = (cs[i].h + cs[i].l) / 2, bu = mid + mult * a[i], bl = mid - mult * a[i];
    if (!Number.isFinite(fu)) { fu = bu; fl = bl; d = cs[i].c >= mid ? 1 : -1; }
    else {
      const pc = cs[i - 1].c;
      fu = bu < fu || pc > fu ? bu : fu; fl = bl > fl || pc < fl ? bl : fl;
      if (d === 1 && cs[i].c < fl) d = -1; else if (d === -1 && cs[i].c > fu) d = 1;
    }
    dir[i] = d; line[i] = d === 1 ? fl : fu;
  }
  return { dir, line };
}
export function stoch(cs, k = 14, ds = 3) {
  const raw = NaNs(cs.length);
  for (let i = k - 1; i < cs.length; i++) { let hi = -Infinity, lo = Infinity; for (let j = i - k + 1; j <= i; j++) { hi = Math.max(hi, cs[j].h); lo = Math.min(lo, cs[j].l); } raw[i] = hi > lo ? (100 * (cs[i].c - lo)) / (hi - lo) : 50; }
  const sm = (a, n) => { const o = NaNs(a.length); for (let i = 0; i < a.length; i++) { if (i < n - 1 || a.slice(i - n + 1, i + 1).some((x) => !Number.isFinite(x))) continue; o[i] = a.slice(i - n + 1, i + 1).reduce((x, y) => x + y, 0) / n; } return o; };
  const K = sm(raw, ds); return { k: K, d: sm(K, ds) };
}
export function vwap(cs, days) {
  const out = NaNs(cs.length); let pv = 0, vv = 0, cur = null;
  for (let i = 0; i < cs.length; i++) {
    if (days[i] !== cur) { cur = days[i]; pv = 0; vv = 0; }
    const tp = (cs[i].h + cs[i].l + cs[i].c) / 3, v = cs[i].v || 0;
    pv += tp * v; vv += v; out[i] = vv > 0 ? pv / vv : tp;
  }
  return out;
}
// highest high / lowest low of the previous n bars (excluding the current one)
export function prevHigh(cs, n) { const o = NaNs(cs.length); for (let i = n; i < cs.length; i++) { let m = -Infinity; for (let j = i - n; j < i; j++) m = Math.max(m, cs[j].h); o[i] = m; } return o; }
export function prevLow(cs, n) { const o = NaNs(cs.length); for (let i = n; i < cs.length; i++) { let m = Infinity; for (let j = i - n; j < i; j++) m = Math.min(m, cs[j].l); o[i] = m; } return o; }

const crossUp = (a, b, i) => i > 0 && a[i - 1] <= b[i - 1] && a[i] > b[i];
const crossDn = (a, b, i) => i > 0 && a[i - 1] >= b[i - 1] && a[i] < b[i];


// ---------------- candlestick patterns ----------------
const bodyOf = (c) => Math.abs(c.c - c.o), rngOf = (c) => c.h - c.l, upW = (c) => c.h - Math.max(c.o, c.c), loW = (c) => Math.min(c.o, c.c) - c.l;
// prior move over n bars before bar i, in ATR units (negative = down-trend)
const prior = (cl, a, i, n = 5) => (i >= n + 1 && Number.isFinite(a[i - 1]) && a[i - 1] > 0 ? (cl[i - 1] - cl[i - 1 - n]) / a[i - 1] : 0);
export function patHammer(cs, cl, a, i) {
  const c = cs[i], r = rngOf(c); if (i < 7 || !(r > 0) || !(a[i] > 0) || r < 0.5 * a[i] || bodyOf(c) > 0.35 * r) return 0;
  const p = prior(cl, a, i);
  if (loW(c) >= 0.6 * r && upW(c) <= 0.15 * r && p < -1) return 1;   // hammer after a decline
  if (upW(c) >= 0.6 * r && loW(c) <= 0.15 * r && p > 1) return -1;   // shooting star after a rally
  return 0;
}
export function patDoji(cs, cl, a, i) { // confirmed: doji on the previous bar, this bar closes beyond it in the reversal direction
  if (i < 8) return 0; const d = cs[i - 1], r = rngOf(d); if (!(r > 0) || !(a[i - 1] > 0) || bodyOf(d) > 0.1 * r || r < 0.5 * a[i - 1]) return 0;
  const p = prior(cl, a, i - 1), c = cs[i];
  if (p < -1 && c.c > c.o && c.c > d.h) return 1;
  if (p > 1 && c.c < c.o && c.c < d.l) return -1;
  return 0;
}
export function patEngulf(cs, cl, a, i) {
  if (i < 7) return 0; const q = cs[i - 1], c = cs[i], p = prior(cl, a, i);
  if (q.c < q.o && c.c > c.o && c.o <= q.c && c.c >= q.o && bodyOf(c) > bodyOf(q) && p < -1) return 1;
  if (q.c > q.o && c.c < c.o && c.o >= q.c && c.c <= q.o && bodyOf(c) > bodyOf(q) && p > 1) return -1;
  return 0;
}
export function patStar(cs, cl, a, i) {
  if (i < 8) return 0; const x = cs[i - 2], m = cs[i - 1], c = cs[i], p = prior(cl, a, i - 1);
  if (!(a[i] > 0) || bodyOf(x) < 0.7 * a[i] || bodyOf(x) < 0.5 * rngOf(x) || bodyOf(m) > 0.3 * bodyOf(x)) return 0;
  if (x.c < x.o && c.c > c.o && c.c > (x.o + x.c) / 2 && p < -1) return 1;   // morning star
  if (x.c > x.o && c.c < c.o && c.c < (x.o + x.c) / 2 && p > 1) return -1;   // evening star
  return 0;
}
// Fair value gap: 3-bar imbalance (bar k-2 high below bar k low = bullish gap). Trade the first retest that holds.
export function fvgScan(cs, days, a) {
  const sig = new Array(cs.length).fill(0); let open = [], cur = null;
  for (let i = 0; i < cs.length; i++) {
    if (days[i] !== cur) { cur = days[i]; open = []; }
    open = open.filter((g) => i - g.k <= 24);
    for (const g of open) {
      if (g.used || i <= g.k) continue;
      if (g.dir > 0) { if (cs[i].c < g.bot) g.used = true; else if (cs[i].l <= g.top && cs[i].c > cs[i].o && cs[i].c >= (g.top + g.bot) / 2) { sig[i] = sig[i] || 1; g.used = true; } }
      else { if (cs[i].c > g.top) g.used = true; else if (cs[i].h >= g.bot && cs[i].c < cs[i].o && cs[i].c <= (g.top + g.bot) / 2) { sig[i] = sig[i] || -1; g.used = true; } }
    }
    if (i >= 2 && a[i] > 0) {
      if (cs[i].l > cs[i - 2].h && cs[i].l - cs[i - 2].h >= 0.3 * a[i]) open.push({ dir: 1, k: i, bot: cs[i - 2].h, top: cs[i].l });
      else if (cs[i].h < cs[i - 2].l && cs[i - 2].l - cs[i].h >= 0.3 * a[i]) open.push({ dir: -1, k: i, top: cs[i - 2].l, bot: cs[i].h });
    }
  }
  return { sig, open: open.filter((g) => !g.used) };
}
const barDesc = (c) => { const r = rngOf(c); if (!(r > 0)) return "flat bar"; const b = bodyOf(c) / r; return b <= 0.1 ? "doji-like (tiny body)" : loW(c) >= 0.6 * r ? "long lower wick" : upW(c) >= 0.6 * r ? "long upper wick" : b >= 0.7 ? (c.c > c.o ? "strong bullish body" : "strong bearish body") : "ordinary bar"; };

// ---------------- strategies ----------------
// prepare(ctx) returns { entry(i)->+1|-1|0, exit?(i,pos)->bool, stopATR? | stopPrice?(i,dir,entry), targetR?, oncePerDay? }
export const STRATEGIES = [
  {
    id: "ema_cross", group: "indicator", name: "EMA 9/21 crossover", classes: ["crypto", "stocks"],
    desc: "Trend following. Long when the 9 EMA crosses above the 21 EMA, short on the reverse. Exit on the opposite cross. Stop 1.5 ATR.",
    prepare({ closes }) { const f = ema(closes, 9), s = ema(closes, 21); return { stopATR: 1.5, entry: (i) => (crossUp(f, s, i) ? 1 : crossDn(f, s, i) ? -1 : 0), exit: (i, p) => (p.dir > 0 ? crossDn(f, s, i) : crossUp(f, s, i)) }; }
  },
  {
    id: "rsi_reversion", group: "indicator", name: "RSI(14) reversion", classes: ["crypto", "stocks"],
    desc: "Counter-trend. Long when RSI climbs back above 30, short when it falls back below 70. Exit when RSI returns to 55 (long) or 45 (short). Stop 2 ATR.",
    prepare({ closes }) { const r = rsi(closes, 14); return { stopATR: 2, entry: (i) => (i > 0 && r[i - 1] < 30 && r[i] >= 30 ? 1 : i > 0 && r[i - 1] > 70 && r[i] <= 70 ? -1 : 0), exit: (i, p) => (p.dir > 0 ? r[i] >= 55 : r[i] <= 45) }; }
  },
  {
    id: "bollinger_reversion", group: "indicator", name: "Bollinger band reversion", classes: ["crypto", "stocks"],
    desc: "Fade stretches. Long when price closes back inside the lower 20/2 band, short when it closes back inside the upper band. Exit at the middle band. Stop 2 ATR.",
    prepare({ closes }) { const b = boll(closes, 20, 2); return { stopATR: 2, entry: (i) => (i > 0 && closes[i - 1] < b.lo[i - 1] && closes[i] >= b.lo[i] ? 1 : i > 0 && closes[i - 1] > b.up[i - 1] && closes[i] <= b.up[i] ? -1 : 0), exit: (i, p) => (p.dir > 0 ? closes[i] >= b.mid[i] : closes[i] <= b.mid[i]) }; }
  },
  {
    id: "vwap_pullback", group: "indicator", name: "VWAP pullback with trend", classes: ["crypto", "stocks"],
    desc: "With the trend (20 EMA vs 50 EMA), buy when price reclaims the day's VWAP from below, short when it loses VWAP from above. Stop 1.5 ATR, target 2R.",
    prepare({ closes, candles, days }) { const v = vwap(candles, days), e20 = ema(closes, 20), e50 = ema(closes, 50); return { stopATR: 1.5, targetR: 2, entry: (i) => (crossUp(closes, v, i) && e20[i] > e50[i] ? 1 : crossDn(closes, v, i) && e20[i] < e50[i] ? -1 : 0) }; }
  },
  {
    id: "opening_range", group: "indicator", name: "Opening range breakout (first 30 min)", classes: ["crypto", "stocks"],
    desc: "Mark the high and low of the first 30 minutes of the day (stocks: 9:30 ET, crypto: 00:00 UTC). Trade the first close beyond it, one trade per day. Stop at the other side of the range, target 2R.",
    prepare({ candles, days, tf = 15 }) {
      const nb = Math.max(1, Math.round(30 / tf));
      const hi = NaNs(candles.length), lo = NaNs(candles.length), idx = []; let cur = null, k = 0, h = -Infinity, l = Infinity;
      for (let i = 0; i < candles.length; i++) {
        if (days[i] !== cur) { cur = days[i]; k = 0; h = -Infinity; l = Infinity; }
        if (k < nb) { h = Math.max(h, candles[i].h); l = Math.min(l, candles[i].l); }
        else { hi[i] = h; lo[i] = l; }
        idx.push(k++);
      }
      return { oncePerDay: true, targetR: 2, entry: (i) => (candles[i].c > hi[i] ? 1 : candles[i].c < lo[i] ? -1 : 0), stopPrice: (i, dir) => (dir > 0 ? lo[i] : hi[i]) };
    }
  },
  {
    id: "donchian_breakout", group: "indicator", name: "20-bar breakout", classes: ["crypto", "stocks"],
    desc: "Momentum. Long on a close above the prior 20-bar high, short below the prior 20-bar low. Exit on a close beyond the opposite 10-bar extreme. Stop 2 ATR.",
    prepare({ candles, closes }) { const h20 = prevHigh(candles, 20), l20 = prevLow(candles, 20), h10 = prevHigh(candles, 10), l10 = prevLow(candles, 10); return { stopATR: 2, entry: (i) => (closes[i] > h20[i] ? 1 : closes[i] < l20[i] ? -1 : 0), exit: (i, p) => (p.dir > 0 ? closes[i] < l10[i] : closes[i] > h10[i]) }; }
  },
  {
    id: "macd_trend", group: "indicator", name: "MACD cross with 200 EMA filter", classes: ["crypto", "stocks"],
    desc: "Long on a MACD(12,26,9) bullish cross while price is above its 200 EMA, short on a bearish cross below it. Exit on the opposite cross. Stop 2 ATR.",
    prepare({ closes }) {
      const f = ema(closes, 12), s = ema(closes, 26), m = f.map((x, i) => x - s[i]), sig = ema(m.map((x) => (Number.isFinite(x) ? x : NaN)), 9), e200 = ema(closes, 200);
      return { stopATR: 2, entry: (i) => (crossUp(m, sig, i) && closes[i] > e200[i] ? 1 : crossDn(m, sig, i) && closes[i] < e200[i] ? -1 : 0), exit: (i, p) => (p.dir > 0 ? crossDn(m, sig, i) : crossUp(m, sig, i)) };
    }
  },
  {
    id: "adx_pullback", group: "indicator", name: "ADX trend pullback", classes: ["crypto", "stocks"],
    desc: "Only when ADX(14) is above 25. In an up-trend (+DI over -DI) buy when RSI recovers above 45; in a down-trend short when RSI falls back below 55. Stop 1.5 ATR, target 2R.",
    prepare({ closes, candles }) { const a = adx(candles, 14), r = rsi(closes, 14); return { stopATR: 1.5, targetR: 2, entry: (i) => (a.adx[i] > 25 && a.pdi[i] > a.mdi[i] && i > 0 && r[i - 1] < 45 && r[i] >= 45 ? 1 : a.adx[i] > 25 && a.mdi[i] > a.pdi[i] && i > 0 && r[i - 1] > 55 && r[i] <= 55 ? -1 : 0) }; }
  }
  ,{
    id: "supertrend", group: "indicator", name: "Supertrend (10, 3)", classes: ["crypto", "stocks"],
    desc: "Trend following. Long when price closes above the Supertrend line (ATR 10 x 3) and it flips up, short when it flips down. Exit on the next flip. Stop 3 ATR.",
    prepare({ candles }) { const t = supertrend(candles, 10, 3); return { stopATR: 3, entry: (i) => (i > 0 && t.dir[i - 1] === -1 && t.dir[i] === 1 ? 1 : i > 0 && t.dir[i - 1] === 1 && t.dir[i] === -1 ? -1 : 0), exit: (i, p) => (p.dir > 0 ? t.dir[i] === -1 : t.dir[i] === 1) }; }
  },
  {
    id: "stoch_reversion", group: "indicator", name: "Stochastic (14,3,3) reversal", classes: ["crypto", "stocks"],
    desc: "Counter-trend. Long when %K crosses above %D while both are below 20 (oversold), short when %K crosses below %D above 80. Exit when %K crosses 50. Stop 2 ATR.",
    prepare({ candles }) { const st = stoch(candles, 14, 3); return { stopATR: 2, entry: (i) => (crossUp(st.k, st.d, i) && st.k[i] < 25 ? 1 : crossDn(st.k, st.d, i) && st.k[i] > 75 ? -1 : 0), exit: (i, p) => (p.dir > 0 ? st.k[i] >= 50 : st.k[i] <= 50) }; }
  }
  ,{
    id: "hammer_star", group: "candle", name: "Hammer / shooting star", classes: ["crypto", "stocks"],
    desc: "Candlestick reversal. A hammer (long lower wick, small body) after a 1+ ATR decline goes long; a shooting star (long upper wick) after a 1+ ATR rally goes short. Stop 1.5 ATR, target 2R.",
    prepare({ candles, closes, atr: a }) { return { stopATR: 1.5, targetR: 2, entry: (i) => patHammer(candles, closes, a, i) }; }
  },
  {
    id: "doji_reversal", group: "candle", name: "Doji reversal (confirmed)", classes: ["crypto", "stocks"],
    desc: "Candlestick reversal. After a 1+ ATR move, a doji (tiny body) followed by a bar that closes beyond it the other way. Needs confirmation, so it enters a bar later than the pattern. Stop 1.5 ATR, target 2R.",
    prepare({ candles, closes, atr: a }) { return { stopATR: 1.5, targetR: 2, entry: (i) => patDoji(candles, closes, a, i) }; }
  },
  {
    id: "engulfing", group: "candle", name: "Engulfing candle", classes: ["crypto", "stocks"],
    desc: "Candlestick reversal. A bullish engulfing bar after a decline goes long, a bearish engulfing bar after a rally goes short. Stop 1.5 ATR, target 2R.",
    prepare({ candles, closes, atr: a }) { return { stopATR: 1.5, targetR: 2, entry: (i) => patEngulf(candles, closes, a, i) }; }
  },
  {
    id: "morning_evening_star", group: "candle", name: "Morning / evening star", classes: ["crypto", "stocks"],
    desc: "Three-candle reversal. A big down bar, a small indecision bar, then an up bar closing past the first bar's midpoint (morning star, long), or the mirror image (evening star, short). Stop 1.5 ATR, target 2R.",
    prepare({ candles, closes, atr: a }) { return { stopATR: 1.5, targetR: 2, entry: (i) => patStar(candles, closes, a, i) }; }
  },
  {
    id: "fvg_retest", group: "candle", name: "Fair value gap retest", classes: ["crypto", "stocks"],
    desc: "Smart-money style. A 3-candle gap (imbalance) is left behind; when price returns into it the same day and closes back in the gap's direction, trade with the gap. Gaps expire after 24 bars or if price closes through them. Stop 1.5 ATR, target 2R.",
    prepare({ candles, days, atr: a }) { const g = fvgScan(candles, days, a); return { stopATR: 1.5, targetR: 2, entry: (i) => g.sig[i] }; }
  }
];

const symStats = (tr) => ({ all: stats(tr), trend: stats(tr.filter((t) => t.reg === "trend")), range: stats(tr.filter((t) => t.reg === "range")) });
export const regimeOf = (a) => (Number.isFinite(a) ? (a >= 25 ? "trend" : "range") : "n/a");

// ---------------- engine ----------------
export function simulate(candles, strat, { cost, dayOf, tf = 15 }) {
  const n = candles.length, days = candles.map((c) => dayOf(c.t)), closes = candles.map((c) => c.c), atrA = atr(candles, 14);
  const S = strat.prepare({ candles, closes, days, atr: atrA, tf }); const adxA = adx(candles, 14).adx;
  const trades = []; let pos = null; const tradedDay = new Set();
  const close = (i, price) => { trades.push({ t0: pos.t0, t1: candles[i].t, dir: pos.dir, reg: pos.reg, ret: pos.dir * (price / pos.entry - 1) - 2 * cost }); pos = null; };
  for (let i = 0; i < n; i++) {
    const c = candles[i], last = i === n - 1 || days[i + 1] !== days[i];
    if (pos && pos.idx <= i) {
      let px = null;
      if (pos.dir > 0) { if (c.l <= pos.stop) px = Math.min(pos.stop, c.o); else if (pos.target && c.h >= pos.target) px = Math.max(pos.target, c.o); }
      else { if (c.h >= pos.stop) px = Math.max(pos.stop, c.o); else if (pos.target && c.l <= pos.target) px = Math.min(pos.target, c.o); }
      if (px === null && S.exit && S.exit(i, pos)) px = c.c;
      if (px === null && last) px = c.c;
      if (px !== null) close(i, px);
    }
    if (!pos && !last) {
      const dir = S.entry(i);
      if (dir && !(S.oncePerDay && tradedDay.has(days[i]))) {
        const e = candles[i + 1].o; let stop;
        if (S.stopPrice) stop = S.stopPrice(i, dir, e);
        else if (Number.isFinite(atrA[i])) stop = e - dir * S.stopATR * atrA[i];
        if (Number.isFinite(stop) && (dir > 0 ? stop < e : stop > e)) {
          const R = Math.abs(e - stop);
          pos = { dir, idx: i + 1, entry: e, stop, target: S.targetR ? e + dir * S.targetR * R : null, t0: candles[i + 1].t, reg: regimeOf(adxA[i]) };
          tradedDay.add(days[i]);
        }
      }
    }
  }
  return trades;
}

// ---------------- statistics ----------------
export function stats(trades) {
  const n = trades.length;
  if (!n) return { n: 0 };
  const w = trades.filter((t) => t.ret > 0), l = trades.filter((t) => t.ret <= 0);
  const sw = w.reduce((a, t) => a + t.ret, 0), sl = -l.reduce((a, t) => a + t.ret, 0);
  const mean = trades.reduce((a, t) => a + t.ret, 0) / n;
  const sd = Math.sqrt(trades.reduce((a, t) => a + (t.ret - mean) ** 2, 0) / Math.max(1, n - 1));
  // additive: every trade uses the same size, so returns add up (no compounding)
  let cum = 0, peak = 0, dd = 0;
  for (const t of [...trades].sort((a, c) => a.t1 - c.t1)) { cum += t.ret; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
  return {
    n, winRate: w.length / n, wins: w.length,
    avgWin: w.length ? sw / w.length : 0, avgLoss: l.length ? sl / l.length : 0,
    pf: sl > 0 ? Math.min(99, sw / sl) : sw > 0 ? 99 : 0,
    expectancy: mean, se: sd / Math.sqrt(n), tstat: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0,
    total: cum, maxDD: dd
  };
}
export function curve(trades, points = 90) {
  const t = [...trades].sort((a, b) => a.t1 - b.t1); let cum = 0; const all = [0];
  for (const x of t) { cum += x.ret; all.push(cum); }
  if (all.length <= points) return all;
  const out = []; for (let i = 0; i < points; i++) out.push(all[Math.round((i * (all.length - 1)) / (points - 1))]);
  return out;
}

// ---------------- status text ----------------
function statusText(id, ctx, i) {
  const { closes, candles, days } = ctx, f = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");
  switch (id) {
    case "ema_cross": { const a = ema(closes, 9)[i], b = ema(closes, 21)[i]; return a > b ? "9 EMA is above 21 EMA (up-trend), waiting for a cross" : "9 EMA is below 21 EMA (down-trend), waiting for a cross"; }
    case "rsi_reversion": { const r = rsi(closes, 14)[i]; return "RSI " + f(r) + (r < 30 ? ", oversold: long fires when it climbs back above 30" : r > 70 ? ", overbought: short fires when it falls back below 70" : ", mid-range, no stretch to fade"); }
    case "bollinger_reversion": { const b = boll(closes, 20, 2); return closes[i] < b.lo[i] ? "Below the lower band, long fires on a close back inside" : closes[i] > b.up[i] ? "Above the upper band, short fires on a close back inside" : "Inside the bands, nothing to fade"; }
    case "vwap_pullback": { const v = vwap(candles, days)[i]; return "Price is " + (closes[i] > v ? "above" : "below") + " day VWAP, " + (ema(closes, 20)[i] > ema(closes, 50)[i] ? "20 EMA over 50 EMA" : "20 EMA under 50 EMA"); }
    case "opening_range": return "Fires once per day on the first close outside the opening 30-minute range";
    case "donchian_breakout": { const h = prevHigh(candles, 20)[i], l = prevLow(candles, 20)[i]; return "20-bar range " + f(l, 2) + " to " + f(h, 2) + ", needs a close outside"; }
    case "macd_trend": { const e = ema(closes, 200)[i]; return "Price is " + (closes[i] > e ? "above" : "below") + " the 200 EMA, waiting for a MACD cross " + (closes[i] > e ? "up" : "down"); }
    case "supertrend": { const t = supertrend(candles, 10, 3); return "Supertrend is " + (t.dir[i] === 1 ? "bullish" : "bearish") + " (line at " + f(t.line[i], 2) + "), waiting for a flip"; }
    case "stoch_reversion": { const st = stoch(candles, 14, 3); return "Stochastic %K " + f(st.k[i], 0) + (st.k[i] < 25 ? ", oversold: long fires on a bullish %K/%D cross" : st.k[i] > 75 ? ", overbought: short fires on a bearish cross" : ", mid-range, no stretch to fade"); }
    case "hammer_star": return "Last bar: " + barDesc(candles[i]) + ". Needs a long wick after a 1+ ATR " + (prior(closes, ctx.atr, i + 1) < 0 ? "decline (hammer)" : "rally (shooting star)");
    case "doji_reversal": return "Last bar: " + barDesc(candles[i]) + ". Needs a doji after a 1+ ATR move, then a confirming bar";
    case "engulfing": return "Last bar: " + barDesc(candles[i]) + ". Needs a bar that fully engulfs the prior one after a 1+ ATR move";
    case "morning_evening_star": return "Last bar: " + barDesc(candles[i]) + ". Needs big bar, small bar, then a reversal bar past the first bar's midpoint";
    case "fvg_retest": { const g = fvgScan(candles, days, ctx.atr).open, u = g.filter((x) => x.dir > 0).length, d = g.length - u; return g.length ? "Open gaps waiting for a retest: " + u + " bullish, " + d + " bearish" : "No open fair value gap today"; }
    case "adx_pullback": { const a = adx(candles, 14).adx[i]; return a > 25 ? "ADX " + f(a) + ", trending: waiting for an RSI pullback recovery" : "ADX " + f(a) + ", below 25: this strategy is switched off"; }
  }
  return "";
}

// ---------------- aggregation (merge fine candles into the chosen time frame) ----------------
export function aggregate(cs, k, srcSec, dayOf, isCrypto) {
  if (k === 1) return cs.map((c) => ({ ...c, n: 1 }));
  const out = [], span = k * srcSec; let cur = null, curKey = null, curDay = null, dayStart = 0;
  for (const c of cs) {
    const d = dayOf(c.t);
    if (d !== curDay) { curDay = d; dayStart = isCrypto ? Math.floor(c.t / 86400) * 86400 : c.t; } // stocks: first bar of the session
    const b = Math.floor((c.t - dayStart) / span), key = d + ":" + b;
    if (key !== curKey) { cur = { t: dayStart + b * span, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v || 0, n: 1 }; out.push(cur); curKey = key; }
    else { cur.h = Math.max(cur.h, c.h); cur.l = Math.min(cur.l, c.l); cur.c = c.c; cur.v += c.v || 0; cur.n++; }
  }
  return out;
}
const dayFn = (cls) => (cls === "crypto" ? dayOfCrypto : dayOfStock);
const closedBars = (e, nowSec) => aggregate([...e.src.values()].sort((a, b) => a.t - b.t), e.tf.k, e.tf.src * 60, dayFn(e.cls), e.cls === "crypto").filter((c) => c.t + e.tf.min * 60 <= nowSec);

export function normalizeSymbol(raw, cls) {
  let s = String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
  if (cls === "crypto") { if (!s.includes("-")) s += "-USD"; return /^[A-Z0-9]{2,10}-USD$/.test(s) ? s : null; }
  return /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s) ? s : null;
}
export const tfById = (id) => TFS.find((t) => t.id === id);
export function options() {
  return { tfs: TFS.map(({ id, min, days }) => ({ id, min, days })), strategies: STRATEGIES.map(({ id, name, desc, group }) => ({ id, name, desc, group })), symbols: { crypto: CRYPTO, stocks: STOCKS }, cost: COST };
}

// ---------------- analysis cache: one entry per market + time frame, built only when asked ----------------
const MIN_REGIME_N = 30, Z = 1.645, MAX_ENTRIES = 24, REBUILD_MS = 30 * 60 * 1000, REFRESH_MS = 45 * 1000;
export const feeds = { fetchCrypto, fetchStock, recentCrypto, recentStock }; // overridable in tests
export const cache = new Map();

async function backtest(e, nowSec = Date.now() / 1000) {
  const bars = closedBars(e, nowSec);
  if (bars.length < 300) throw new Error("Only " + bars.length + " " + e.tf.id + " candles available for " + e.sym + " (need 300+). Check the symbol" + (e.cls === "stocks" ? "; stocks only trade US market hours." : "."));
  const cfg = { cost: COST[e.cls], dayOf: dayFn(e.cls), tf: e.tf.min }, res = {};
  e.step = "backtest"; e.done = 0; e.total = STRATEGIES.length;
  for (const s of STRATEGIES) { res[s.id] = symStats(simulate(bars, s, cfg)); e.done++; await tick(); }
  e.res = res; e.samples = { bars: bars.length, from: bars[0].t, to: bars[bars.length - 1].t };
  e.builtAt = Date.now();
}
async function build(e) {
  try {
    e.step = "download"; e.done = 0; e.total = 1;
    const rows = await feeds[e.cls === "crypto" ? "fetchCrypto" : "fetchStock"](e.sym, e.tf.days[e.cls], e.tf.src, (d, t) => { e.done = d; e.total = t; });
    if (!rows.length) throw new Error("No candles returned for " + e.sym + ". Check the symbol.");
    e.src = new Map(rows.map((c) => [c.t, c]));
    await backtest(e);
    e.liveAt = Date.now(); e.status = "ready";
  } catch (err) { e.status = "error"; e.error = String(err.message || err).slice(0, 220); }
}
async function refresh(e) {
  if (e.refreshing) return; e.refreshing = true;
  try {
    for (const c of await feeds[e.cls === "crypto" ? "recentCrypto" : "recentStock"](e.sym, e.tf.src)) e.src.set(c.t, c);
    if (e.src.size > 40000) for (const k of [...e.src.keys()].sort((a, b) => a - b).slice(0, e.src.size - 40000)) e.src.delete(k);
    e.liveAt = Date.now(); e.liveCache = null; e.refreshError = null;
    if (Date.now() - e.builtAt > REBUILD_MS) await backtest(e);
  } catch (err) { e.refreshError = String(err.message || err).slice(0, 160); e.liveAt = Date.now(); }
  e.refreshing = false;
}

function statusCtx(bars, cls) { const closes = bars.map((c) => c.c), days = bars.map((c) => dayFn(cls)(c.t)); return { candles: bars, closes, days, atr: atr(bars, 14) }; }
export function liveFor(e, nowSec = Date.now() / 1000) {
  const bars = closedBars(e, nowSec);
  if (bars.length < 220) return { error: "only " + bars.length + " closed candles available" };
  const ctx = { ...statusCtx(bars, e.cls), tf: e.tf.min }, li = bars.length - 1, a = adx(bars, 14), regime = regimeOf(a.adx[li]);
  const ranked = [];
  for (const s of STRATEGIES) {
    const R = e.res?.[s.id]; if (!R) continue;
    const own = R[regime], useReg = own && own.n >= MIN_REGIME_N, st = useReg ? own : R.all;
    let signal = 0, last = null;
    try {
      const ent = s.prepare(ctx).entry; signal = ent(li) || 0;
      for (let i = li; i >= Math.max(1, li - 800); i--) { const d = i === li ? signal : ent(i); if (d) { last = { dir: d, t: bars[i].t, ago: li - i }; break; } }
    } catch { signal = 0; }
    const lb = (st.n ? st.expectancy : 0) - Z * (st.se || 0);
    ranked.push({ id: s.id, name: s.name, group: s.group, signal, last, status: statusText(s.id, ctx, li), basis: useReg ? regime + " market" : "all conditions", n: st.n, winRate: st.winRate || 0, expectancy: st.expectancy || 0, avgWin: st.avgWin || 0, avgLoss: st.avgLoss || 0, lb, edge: lb > 0 && st.n >= 10 });
  }
  ranked.sort((x, y) => y.lb - x.lb);
  return { price: bars[li].c, barEnd: bars[li].t + e.tf.min * 60, regime, adx: a.adx[li], bias: a.pdi[li] > a.mdi[li] ? "up" : "down", ranked };
}

function payload(e) {
  const base = { sym: e.sym, cls: e.cls, tf: e.tf.id };
  if (e.status === "loading") return { ...base, status: "loading", step: e.step, done: e.done, total: e.total };
  if (e.status === "error") { cache.delete(e.key); return { ...base, status: "error", error: e.error }; }
  const now = Date.now() / 1000;
  if (Date.now() - e.liveAt > REFRESH_MS) refresh(e);
  if (!e.liveCache || e.liveCache.at !== e.liveAt) e.liveCache = { at: e.liveAt, val: liveFor(e, now) };
  const v = e.liveCache.val, age = v.barEnd ? now - v.barEnd : 0, stale = age > 2 * e.tf.min * 60;
  const live = v.error ? v : { ...v, age, stale, ranked: stale ? v.ranked.map((r) => ({ ...r, signal: 0 })) : v.ranked };
  return { ...base, status: "ready", serverNow: now, builtAt: e.builtAt, liveAt: e.liveAt, refreshing: e.refreshing, refreshError: e.refreshError, samples: e.samples, cost: COST[e.cls], live };
}
export function getAnalysis(raw, cls, tfId) {
  if (!["crypto", "stocks"].includes(cls)) throw new Error("Pick crypto or stocks.");
  const tf = tfById(tfId); if (!tf) throw new Error("Unknown time frame.");
  const sym = normalizeSymbol(raw, cls); if (!sym) throw new Error("That does not look like a valid " + (cls === "crypto" ? "coin (try BTC, LINK, AVAX)." : "ticker (try SPY, COIN, META)."));
  const key = cls + "|" + sym + "|" + tf.id; let e = cache.get(key);
  if (!e) {
    if (cache.size >= MAX_ENTRIES) { const old = [...cache.values()].sort((a, b) => a.lastAccess - b.lastAccess)[0]; if (old) cache.delete(old.key); }
    e = { key, sym, cls, tf, status: "loading", step: "download", done: 0, total: 1, lastAccess: 0, src: new Map(), res: null };
    cache.set(key, e); build(e);
  }
  e.lastAccess = Date.now();
  return payload(e);
}
