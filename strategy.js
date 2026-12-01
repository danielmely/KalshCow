// The strategy engine. Given everything Kalshi's history says, plus the user's money and the
// time left, find ONE strategy: which side, what price band, when to cash out, how much to put in.
//
// Honesty rules built in:
//  * Prices include a 1-cent slippage on every trade and Kalshi's taker fee (7% x P x (1-P)).
//  * The strategy is CHOSEN on the older 70% of markets and CHECKED on the newest 30%. It is only
//    recommended if it also made money on markets it never saw while being chosen.
//  * Selection uses a conservative statistical lower bound, because thousands of combinations are compared.
//  * Position size is a quarter of the Kelly bet, using the lower bound of the edge, capped at 10%.
import { MISSING } from "./history.js";

export const FEE = 0.07, SLIP = 1, Z_SEL = 2.0, Z_SIZE = 1.645, MIN_TRAIN = 40, MIN_CLUSTERS = 15, MIN_TEST = 20, TOP_K = 8, Z_TEST = 1.28, KELLY_FRACTION = 0.25, MAX_FRACTION = 0.10, LEAN_FRACTION = 0.02;
export const BANDS = [[1, 10], [10, 20], [20, 30], [30, 40], [40, 50], [50, 60], [60, 70], [70, 80], [80, 90], [90, 100]];
export const RULES = [{ id: "hold" }, { id: "tp", x: 3 }, { id: "tp", x: 6 }, { id: "tp", x: 10 }, { id: "tp", x: 20 }];
export const feeC = (c) => (FEE * c * (100 - c)) / 100; // cents per contract

const bandOf = (sp) => BANDS.findIndex(([lo, hi]) => sp >= lo && sp < hi);

// One historical bet: entering `side` at k minutes before close under `rule`.
// Returns { bi (band index), r (net return per $ staked), hit } or null when it could not have been placed.
export function simulate(s, k, side, rule) {
  const p = s.p, y = p[k];
  if (y === MISSING) return null;
  const sp = side === "yes" ? y : 100 - y, bi = bandOf(sp);
  if (bi < 0) return null;
  const c = sp + SLIP; if (c >= 99) return null;
  const cost = c + feeC(c), win = side === "yes" ? s.won : !s.won;
  if (rule.id === "tp") {
    const target = c + rule.x; if (target > 99) return null;
    for (let j = k - 1; j >= 1; j--) {
      if (p[j] === MISSING) continue;
      const sj = side === "yes" ? p[j] : 100 - p[j];
      if (sj >= target) { const exit = sj - SLIP; return { bi, r: (exit - feeC(exit) - cost) / cost, hit: true }; }
    }
  }
  return { bi, r: ((win ? 100 : 0) - cost) / cost, hit: false };
}

// Markets from the same event (e.g. every strike of one Bitcoin hour) resolve together, so they are
// not independent. This standard error groups returns by event, which is the honest way to count them.
export function meanSeCluster(items) {
  const n = items.length; if (!n) return { n: 0, mean: 0, se: 0, g: 0 };
  const mean = items.reduce((x, y) => x + y.r, 0) / n, groups = new Map();
  for (const it of items) groups.set(it.c, (groups.get(it.c) || 0) + (it.r - mean));
  const g = groups.size; if (g < 2) return { n, mean, se: Infinity, g };
  let ss = 0; for (const u of groups.values()) ss += u * u;
  return { n, mean, se: Math.sqrt((g / (g - 1)) * ss) / n, g };
}
export function meanSe(a) {
  const n = a.length; if (!n) return { n: 0, mean: 0, se: 0 };
  const mean = a.reduce((x, y) => x + y, 0) / n;
  const sd = n > 1 ? Math.sqrt(a.reduce((x, y) => x + (y - mean) ** 2, 0) / (n - 1)) : 0;
  return { n, mean, se: sd / Math.sqrt(n) };
}

// Fraction of money maximizing average log growth on the (lower-bound-shrunk) returns.
export function kellyFraction(rs, shift) {
  const adj = rs.map((r) => r - shift); let best = 0, bestG = 0;
  for (let f = 0.005; f <= 1; f += 0.005) {
    let g = 0; for (const r of adj) g += Math.log(Math.max(1e-9, 1 + f * r));
    g /= adj.length; if (g > bestG) { bestG = g; best = f; }
  }
  return best;
}

const cacheKey = (minutes, cat) => minutes + "|" + cat;
let memo = { arr: null, len: -1, map: new Map() };

export function recommend(samples, { minutes, cat = "ALL" }) {
  minutes = Math.round(minutes);
  if (!(minutes >= 1 && minutes <= 14)) return { ok: false, reason: "Time left must be between 1 and 14 minutes." };
  if (memo.arr !== samples || memo.len !== samples.length) memo = { arr: samples, len: samples.length, map: new Map() };
  const ck = cacheKey(minutes, cat); if (memo.map.has(ck)) return memo.map.get(ck);
  const out = compute(samples, minutes, cat); memo.map.set(ck, out); return out;
}

function compute(samples, minutes, cat) {
  const sorted = [...samples].sort((a, b) => a.close - b.close), split = Math.floor(sorted.length * 0.7);
  const counts = {}; for (const s of sorted) counts[s.cat] = (counts[s.cat] || 0) + 1;
  const scopes = cat !== "ALL" ? [cat] : ["ALL", ...Object.keys(counts).filter((c) => counts[c] >= 150)];
  if (sorted.length < 150) return { ok: false, learning: true, reason: "Still learning from Kalshi history (" + sorted.length + " past markets so far).", total: sorted.length };
  const combos = new Map();
  const slot = (scope, side, bi, ri) => { const key = scope + "|" + side + "|" + bi + "|" + ri; let e = combos.get(key); if (!e) { e = { scope, side, bi, ri, train: [], test: [], all: [], hits: 0 }; combos.set(key, e); } return e; };
  sorted.forEach((s, idx) => {
    const isTest = idx >= split;
    for (const scope of scopes) {
      if (scope !== "ALL" && s.cat !== scope) continue;
      for (const side of ["yes", "no"]) for (let ri = 0; ri < RULES.length; ri++) {
        const o = simulate(s, minutes, side, RULES[ri]); if (!o) continue;
        const e = slot(scope, side, o.bi, ri); const it = { r: o.r, c: s.ev || s.close }; (isTest ? e.test : e.train).push(it); e.all.push(it); if (o.hit) e.hits++;
      }
    }
  });
  const cands = [];
  for (const e of combos.values()) {
    if (e.train.length < MIN_TRAIN) continue;
    const t = meanSeCluster(e.train); if (t.g < MIN_CLUSTERS) continue; cands.push({ e, train: t, score: t.mean - Z_SEL * t.se });
  }
  if (!cands.length) return { ok: false, reason: "Not enough past markets with a tradable price " + minutes + " min before close yet.", total: sorted.length };
  cands.sort((x, y) => y.score - x.score);
  // Take the few best on the older markets, then the first that ALSO clearly worked on the newest markets.
  const gate = (c) => { const te = meanSeCluster(c.e.test), a = meanSeCluster(c.e.all); return c.score > 0 && te.n >= MIN_TEST && te.mean - Z_TEST * te.se > 0 && a.mean - Z_SIZE * a.se > 0; };
  const top = cands.slice(0, TOP_K), winner = top.find(gate), best = winner || cands[0];
  const { e } = best, a = meanSeCluster(e.all), te = meanSeCluster(e.test), lb = a.mean - Z_SIZE * a.se;
  const rule = RULES[e.ri], band = BANDS[e.bi];
  const profitable = e.all.filter((x) => x.r > 0).length / e.all.length;
  const proven = !!winner;
  // "leaning": positive on both old and newest markets but not statistically safe -> only a small trial size
  const leaning = !proven && a.mean > 0 && te.n >= MIN_TEST && te.mean > 0;
  const tier = proven ? "proven" : leaning ? "leaning" : "none";
  const kelly = proven ? kellyFraction(e.all.map((x) => x.r), Number.isFinite(lb) ? a.mean - lb : a.mean) : 0;
  const fraction = proven ? Math.min(KELLY_FRACTION * kelly, MAX_FRACTION) : leaning ? LEAN_FRACTION : 0;
  const why = proven ? null : leaning ? "Positive on old and new markets, but not strongly enough to be sure it is more than luck." : best.score <= 0 ? "No pattern beat the fees by a safe margin." : te.n < MIN_TEST ? "Too few recent markets to double-check the best pattern." : "The best-looking patterns lost money on the newest markets.";
  return {
    ok: true, proven, tier, minutes, scope: e.scope, side: e.side, band, rule: { id: rule.id, x: rule.x || null }, why,
    n: a.n, events: a.g, profitable, hitRate: rule.id === "tp" ? e.hits / e.all.length : null, avgReturn: a.mean, lowReturn: lb,
    test: { n: te.n, avgReturn: te.mean, se: te.se, events: te.g }, train: { n: best.train.n, avgReturn: best.train.mean },
    kelly, fraction, total: sorted.length, from: sorted[0].close, to: sorted[sorted.length - 1].close
  };
}

// ---- Live matching ----
const erf = (x) => { const t = 1 / (1 + 0.3275911 * Math.abs(x)), y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return x >= 0 ? y : -y; };
const Phi = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
export function fairYes(spot, vol, hours, m) {
  const T = Math.max(hours, 0.01) / 8760, sd = vol * Math.sqrt(T);
  const above = (K) => Phi((Math.log(spot / K) - 0.5 * vol * vol * T) / sd);
  if ((m.stype === "greater" || m.stype === "greater_or_equal") && m.floor != null) return above(m.floor);
  if ((m.stype === "less" || m.stype === "less_or_equal") && m.cap != null) return 1 - above(m.cap);
  if (m.stype === "between" && m.floor != null && m.cap != null) return above(m.floor) - above(m.cap);
  return null;
}

export function matchLive(markets, rec, { stake, btc, now = Date.now() }) {
  if (!rec || !rec.ok || rec.tier === "none") return [];
  const T = rec.minutes, [lo, hi] = rec.band, out = [];
  for (const m of markets) {
    if (!m.close) continue;
    const left = (Date.parse(m.close) - now) / 60000; // minutes
    if (left < Math.max(0.5, T - 1) || left > T + 1) continue;
    if (rec.scope !== "ALL" && m.category !== rec.scope) continue;
    const ask = rec.side === "yes" ? m.yes : m.no, sp = ask - SLIP;
    if (!(sp >= lo && sp < hi) || m.vol24 < 20) continue;
    const unit = (ask + feeC(ask)) / 100, contracts = Math.floor(stake / unit);
    const target = rec.rule.id === "tp" && ask + rec.rule.x <= 99 ? ask + rec.rule.x : null;
    let model = null;
    if (btc && btc.spot && /^KXBTC/.test(m.ticker)) {
      const fy = fairYes(btc.spot, btc.vol, left / 60, m);
      if (fy !== null) { const fair = rec.side === "yes" ? fy : 1 - fy; model = { fair: Math.round(fair * 100), edge: Math.round(fair * 100 - ask) }; }
    }
    out.push({ ticker: m.ticker, title: m.title, event: m.event, category: m.category, side: rec.side, ask, left, contracts, cost: contracts * unit, target, vol24: m.vol24, model });
  }
  out.sort((a, b) => ((b.model && b.model.edge > 0) - (a.model && a.model.edge > 0)) || b.vol24 - a.vol24);
  return out.slice(0, 5);
}
