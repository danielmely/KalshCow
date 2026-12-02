// Bot tester: replays real settled Kalshi Bitcoin 15-minute markets, trading automatically by simple fixed rules,
// so a person can see how a kind of bet would have done. Nothing is tuned on the data (no look-ahead): every rule is fixed in advance.
// Prices include a 1-cent slippage and Kalshi's taker fee, exactly like the strategy engine.
import { MISSING, B_LEN } from "./history.js";
import { feeC, SLIP, ctxOf, passes, volFromB } from "./strategy.js";

const DAY = 86400, MAX_BET = 250; // a single bet is capped at $250: these markets are thin, so a bigger order would move the price
export const KINDS = {
  favorite: { label: "Favorite", desc: "Buy the side most likely to win (60-90¢) and hold to the end." },
  longshot: { label: "Long shot", desc: "Buy the cheap side (10-35¢) and hold. Wins rarely, pays a lot." },
  trend: { label: "Trend", desc: "Bet the side Bitcoin is already on, only when it is well clear of the target." },
  gap: { label: "Value gap", desc: "Bet only when a Bitcoin fair-value model says the price is at least 8¢ too low." },
  flip: { label: "Quick flip", desc: "Buy a near 50/50 side and sell as soon as it gains 6¢." },
};
const sideP = (y, side) => (side === "yes" ? y : 100 - y);
function pick(kind, s, k) {
  const y = s.p[k]; if (y === MISSING) return null;
  const fav = y >= 50 ? "yes" : "no", dog = fav === "yes" ? "no" : "yes";
  if (kind === "favorite") { const sp = sideP(y, fav); return sp >= 60 && sp <= 90 ? { side: fav } : null; }
  if (kind === "longshot") { const sp = sideP(y, dog); return sp >= 10 && sp <= 35 ? { side: dog } : null; }
  if (kind === "flip") { const sp = sideP(y, fav); return sp >= 40 && sp <= 60 ? { side: fav, tp: 6 } : null; }
  const vol = s.b && volFromB(s.b, k), ctx = vol ? ctxOf(s.b[k], s.tg, vol, k) : null; if (!ctx) return null;
  if (kind === "trend") { const side = ctx.d >= 0 ? "yes" : "no", sp = sideP(y, side); return sp >= 5 && sp <= 95 && passes({ id: "far", z: 1 }, side, ctx, sp) ? { side } : null; }
  if (kind === "gap") {
    let best = null;
    for (const side of ["yes", "no"]) { const sp = sideP(y, side), g = (side === "yes" ? ctx.fair : 100 - ctx.fair) - sp; if (sp >= 3 && sp <= 97 && passes({ id: "gap", g: 8 }, side, ctx, sp) && (!best || g > best.g)) best = { side, g }; }
    return best;
  }
  return null;
}
// One bet: returns { cost (cents per contract incl. fee), pnl (cents per contract), win } or null.
function settle(s, k, side, tp) {
  const sp = sideP(s.p[k], side), c = sp + SLIP; if (c >= 99) return null;
  const cost = c + feeC(c), won = side === "yes" ? s.won : !s.won;
  if (tp) {
    const goal = c + tp; if (goal > 99) return null;
    for (let j = k - 1; j >= 1; j--) { if (s.p[j] === MISSING) continue; const sj = sideP(s.p[j], side); if (sj >= goal) { const ex = sj - SLIP; return { cost, pnl: ex - feeC(ex) - cost, win: true }; } }
  }
  return { cost, pnl: (won ? 100 : 0) - cost, win: won };
}
export function usable(samples) {
  return samples.filter((s) => s.b && s.tg > 0 && s.b[1] > 0 && Math.abs(s.b[1] / s.tg - 1) < 0.03);
}
export function backtest(samples, { days = 30, amount = 100, kinds = ["favorite"], minutes = 4, pct = 5, now = Date.now() } = {}) {
  days = Math.max(1, Math.min(365, Math.round(+days || 30))); amount = Math.max(1, +amount || 100); minutes = Math.max(1, Math.min(14, Math.round(+minutes || 4))); pct = Math.max(1, Math.min(100, +pct || 5));
  kinds = (kinds || []).filter((k) => KINDS[k]);
  const all = usable(samples), from = now / 1000 - days * DAY;
  const win = all.filter((s) => s.close >= from && s.close <= now / 1000).sort((a, b) => a.close - b.close);
  const cov = { eligible: all.length, markets: win.length, oldest: all.length ? Math.min(...all.map((s) => s.close)) * 1000 : null, newest: all.length ? Math.max(...all.map((s) => s.close)) * 1000 : null };
  cov.spanDays = cov.oldest ? Math.max(0, (Math.min(now, cov.newest) - Math.max(cov.oldest, from * 1000)) / (DAY * 1000)) : 0;
  const per = Object.fromEntries(kinds.map((k) => [k, { kind: k, label: KINDS[k].label, trades: 0, wins: 0, pnl: 0, staked: 0 }]));
  let bal = amount, peak = amount, maxDd = 0, trades = 0, wins = 0, staked = 0; const curve = [[win.length ? win[0].close * 1000 : now, amount]];
  for (const s of win) {
    for (const kd of kinds) {
      const pk = pick(kd, s, minutes); if (!pk) continue;
      const r = settle(s, minutes, pk.side, pk.tp); if (!r) continue;
      const unit = r.cost / 100, n = Math.floor(Math.min(bal * pct / 100, MAX_BET) / unit);
      if (n < 1) continue; // stake smaller than one contract
      const pnl = n * r.pnl / 100, used = n * unit;
      bal += pnl; trades++; staked += used; if (r.win) wins++;
      const e = per[kd]; e.trades++; e.pnl += pnl; e.staked += used; if (r.win) e.wins++;
      if (bal > peak) peak = bal; maxDd = Math.max(maxDd, peak ? (peak - bal) / peak : 0);
      curve.push([s.close * 1000, bal]);
    }
  }
  const step = Math.max(1, Math.ceil(curve.length / 160)), cv = curve.filter((_, i) => i % step === 0 || i === curve.length - 1);
  return { days, amount, minutes, pct, kinds, coverage: cov, start: amount, end: bal, pnl: bal - amount, ret: (bal - amount) / amount, trades, winRate: trades ? wins / trades : null, avgBet: trades ? staked / trades : null, maxDrawdown: maxDd, perKind: kinds.map((k) => ({ ...per[k], winRate: per[k].trades ? per[k].wins / per[k].trades : null })), curve: cv };
}
