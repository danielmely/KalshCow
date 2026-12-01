// Paper-trading bot (stage 1). It makes the same decisions a live bot would, using real live prices, but
// moves no real money: fills are simulated at the ask (the price you would really pay), exits at the bid.
// Everything is logged so the profit and loss shows whether the strategy's edge survives real trading.
import fs from "fs";
import path from "path";
import { feeC, SLIP, ctxOf, passes, filterText } from "./strategy.js";

const FILE = () => path.join(process.env.DATA_DIR || "./data", "bot.json");
const WINDOW = 25;           // seconds after a minute mark during which that part may still be bought
const VOID_AFTER = 2 * 3600; // seconds after close with no result before a position is voided (cost refunded)

export function newState(start = 100) {
  return { v: 1, enabled: false, startBalance: start, cash: start, realized: 0, lots: [], trades: [], plans: {}, log: [], dailyLossPct: 10, day: { key: "", startEquity: start, pnl: 0, halted: false }, seq: 0 };
}

export function createBot({ recFor, onChange = () => {}, state = newState() }) {
  const S = state;
  const note = (now, msg) => { S.log.unshift({ t: now, msg }); if (S.log.length > 40) S.log.length = 40; };
  const openCost = () => S.lots.reduce((a, l) => a + (l.contracts * l.entry) / 100 + l.fee, 0);
  const equity = () => S.cash + openCost();

  function rollDay(now) {
    const key = new Date(now).toISOString().slice(0, 10);
    if (S.day.key !== key) S.day = { key, startEquity: equity(), pnl: 0, halted: false };
  }
  function closeLot(lot, now, reason, result, payout) {
    const cost = (lot.contracts * lot.entry) / 100 + lot.fee, total = lot.proceeds + payout, pnl = total - cost;
    S.cash += payout; S.realized += pnl; S.day.pnl += pnl;
    S.trades.unshift({ t: now, ticker: lot.ticker, side: lot.side, minute: lot.minute, part: lot.part, contracts: lot.contracts, entry: lot.entry, cost, pnl, ret: cost ? pnl / cost : 0, reason, result, expected: lot.expected });
    if (S.trades.length > 500) S.trades.length = 500;
    S.lots = S.lots.filter((l) => l !== lot);
    const limit = (S.day.startEquity * S.dailyLossPct) / 100;
    if (!S.day.halted && S.day.pnl <= -limit) { S.day.halted = true; note(now, "Daily loss limit reached: no new entries today."); }
  }

  function decide(now, mkt) {
    const left = (mkt.close - now) / 1000;
    if (S.day.halted) return { skip: true, reason: "daily loss limit reached" };
    let best = null;
    for (let N = 1; N <= 14; N++) {
      if (left < N * 60 - WINDOW) continue; // that moment has already passed
      const r = recFor(N); if (!r || !r.ok || r.tier === "none") continue;
      const score = (r.lowReturn > 0 ? r.lowReturn : Math.max(0, r.test ? r.test.avgReturn : 0) * 0.5) * r.fraction;
      if (!best || score > best.score) best = { N, r, score };
    }
    if (!best) return { skip: true, reason: "no strategy fits the time left" };
    const { N, r } = best, st = r.stack;
    return { skip: false, minutes: N, filter: r.filter || { id: "any" }, tier: r.tier, side: r.side, lo: r.band[0], hi: r.band[1], rule: r.rule, fraction: r.fraction, parts: st ? st.parts : 1, exit: st ? st.exit : "rule", expected: r.test ? r.test.avgReturn : 0, done: [], partsEff: null, stake: null, decidedAt: now };
  }

  function tryPart(now, mkt, plan, j) {
    const ask = plan.side === "yes" ? mkt.yesAsk : mkt.noAsk, sp = ask - SLIP;
    if (!(ask > 0 && ask < 100)) return note(now, `Part ${j + 1}: no price`);
    const unit = (ask + feeC(ask)) / 100;
    if (plan.stake === null) { // first attempt fixes the size
      plan.stake = plan.fraction * equity();
      plan.partsEff = Math.max(1, Math.min(plan.parts, Math.floor(plan.stake / unit)));
      if (plan.stake < unit) { plan.skip = true; plan.reason = "stake smaller than one contract"; return note(now, `Skipped ${mkt.ticker}: $${plan.stake.toFixed(2)} is less than one contract.`); }
    }
    if (j >= plan.partsEff) return;
    if (plan.filter && plan.filter.id !== "any") {
      const c = ctxOf(mkt.spot, mkt.target, mkt.vol, plan.minutes - j);
      if (!passes(plan.filter, plan.side, c, sp)) return note(now, `Part ${j + 1} skipped: the Bitcoin condition (${filterText(plan.filter)}) is not met.`);
    }
    if (!(sp >= plan.lo && sp < plan.hi)) return note(now, `Part ${j + 1} skipped: ${plan.side.toUpperCase()} at ${ask}¢ is outside ${plan.lo}-${plan.hi - 1}¢.`);
    const contracts = Math.floor(plan.stake / plan.partsEff / unit);
    if (contracts < 1) return note(now, `Part ${j + 1} skipped: too small for one contract.`);
    const fee = (contracts * feeC(ask)) / 100, cost = (contracts * ask) / 100 + fee;
    if (cost > S.cash + 1e-9) return note(now, `Part ${j + 1} skipped: not enough cash.`);
    S.cash -= cost;
    const tp = plan.rule.id === "tp" && ask + plan.rule.x <= 99 ? ask + plan.rule.x : null;
    S.lots.push({ id: ++S.seq, ticker: mkt.ticker, close: mkt.close, side: plan.side, minute: plan.minutes - j, part: j + 1, contracts, entry: ask, fee, tp, half: plan.exit === "half", soldCnt: 0, proceeds: 0, expected: plan.expected, openedAt: now });
    note(now, `Bought ${contracts} ${plan.side.toUpperCase()} at ${ask}¢ (part ${j + 1}, ${plan.minutes - j} min left).`);
  }

  function step(now, mkt, results = {}) {
    rollDay(now);
    // 1. settle finished markets
    for (const lot of [...S.lots]) {
      if (now < lot.close) continue;
      const res = results[lot.ticker];
      if (res === "yes" || res === "no") {
        const remaining = lot.contracts - lot.soldCnt, win = lot.side === res;
        closeLot(lot, now, lot.soldCnt ? "half sold, rest settled" : "settled", res, win ? remaining : 0);
      } else if ((now - lot.close) / 1000 > VOID_AFTER) { closeLot(lot, now, "voided", null, ((lot.contracts - lot.soldCnt) * lot.entry) / 100); note(now, `${lot.ticker} never reported a result: refunded.`); }
    }
    if (!mkt) return;
    const left = (mkt.close - now) / 1000;
    // 2. take profit on this market's open positions
    if (left > 5) for (const lot of [...S.lots]) {
      if (lot.ticker !== mkt.ticker || lot.tp === null) continue;
      const bid = lot.side === "yes" ? 100 - mkt.noAsk : 100 - mkt.yesAsk;
      if (!(bid >= lot.tp)) continue;
      const left0 = lot.contracts - lot.soldCnt, cnt = lot.half ? Math.max(1, Math.floor(lot.contracts / 2)) : left0, n = Math.min(cnt, left0);
      const money = (n * bid) / 100 - (n * feeC(bid)) / 100;
      lot.soldCnt += n; lot.proceeds += money; S.cash += money; lot.tp = null;
      note(now, `Sold ${n} ${lot.side.toUpperCase()} at ${bid}¢ (target hit).`);
      if (lot.soldCnt >= lot.contracts) closeLot(lot, now, "target hit", null, 0);
    }
    // 3. entries
    if (!S.enabled) return;
    let plan = S.plans[mkt.ticker];
    if (!plan) {
      plan = S.plans[mkt.ticker] = decide(now, mkt);
      const keys = Object.keys(S.plans); if (keys.length > 60) for (const k of keys.slice(0, keys.length - 60)) delete S.plans[k];
      note(now, plan.skip ? `Skipping ${mkt.ticker}: ${plan.reason}.` : `Plan for ${mkt.ticker}: ${plan.side.toUpperCase()} ${plan.lo}-${plan.hi - 1}¢ at ${plan.minutes} min left, ${plan.parts} part(s).`);
    }
    if (plan.skip) return;
    for (let j = 0; j < plan.parts; j++) {
      const minute = plan.minutes - j; if (minute < 1) break;
      if (!plan.done[j] && left <= minute * 60 && left >= minute * 60 - WINDOW && left > 8) { plan.done[j] = true; tryPart(now, mkt, plan, j); if (plan.skip) return; }
    }
  }

  function summary(now, currentTicker) {
    const t = S.trades, n = t.length, wins = t.filter((x) => x.pnl > 0).length, cost = t.reduce((a, x) => a + x.cost, 0), pnl = t.reduce((a, x) => a + x.pnl, 0);
    const expected = cost ? t.reduce((a, x) => a + x.expected * x.cost, 0) / cost : null;
    const plan = currentTicker ? S.plans[currentTicker] || null : null;
    return {
      enabled: S.enabled, startBalance: S.startBalance, cash: S.cash, equity: equity(), pnl: equity() - S.startBalance, realized: S.realized,
      stats: { n, wins, winRate: n ? wins / n : null, avgReturn: cost ? pnl / cost : null, expectedReturn: expected },
      lots: S.lots.map((l) => ({ ticker: l.ticker, side: l.side, contracts: l.contracts, entry: l.entry, tp: l.tp, part: l.part, close: l.close })),
      trades: t.slice(0, 12), log: S.log.slice(0, 8), plan: plan ? { skip: !!plan.skip, reason: plan.reason || null, minutes: plan.minutes, side: plan.side, lo: plan.lo, hi: plan.hi, parts: plan.parts, tier: plan.tier } : null,
      day: S.day, dailyLossPct: S.dailyLossPct, now
    };
  }

  return {
    state: S, step, summary, equity,
    setEnabled(v) { S.enabled = !!v; if (S.enabled) S.day.halted = S.day.halted; onChange(); },
    setSettings({ startBalance, dailyLossPct }) {
      if (Number.isFinite(dailyLossPct) && dailyLossPct >= 1 && dailyLossPct <= 100) S.dailyLossPct = dailyLossPct;
      if (Number.isFinite(startBalance) && startBalance >= 1 && startBalance <= 1e7 && S.lots.length === 0 && S.trades.length === 0) { S.startBalance = startBalance; S.cash = startBalance; S.day.startEquity = startBalance; }
      onChange();
    },
    reset(start) { const keep = S.enabled; Object.assign(S, newState(Number.isFinite(start) && start >= 1 ? start : S.startBalance), { enabled: false }); void keep; onChange(); }
  };
}

export function loadState() {
  try { const j = JSON.parse(fs.readFileSync(FILE(), "utf8")); if (j && j.v === 1) return Object.assign(newState(), j, { enabled: false }); } catch {}
  return newState();
}
let pending = null;
export function saveState(S) {
  clearTimeout(pending);
  pending = setTimeout(() => { try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify({ ...S, plans: {} })); } catch {} }, 500);
}
