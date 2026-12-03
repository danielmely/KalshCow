// Economic calendar: events from the free Forex Factory weekly feed (this week + next week, when published), saved on disk so past days stay
// visible, plus the Federal Reserve's published FOMC meeting dates. Times are US Eastern. Impact is High / Medium / Low.
import fs from "fs";
import path from "path";
const FEEDS = process.env.CAL_FEEDS ? process.env.CAL_FEEDS.split(",") : ["https://nfs.faireconomy.media/ff_calendar_thisweek.json", "https://nfs.faireconomy.media/ff_calendar_nextweek.json"];
const FILE = () => path.join(process.env.DATA_DIR || "./data", "calendar.json");
const KEEP_DAYS = 400;
// Federal Reserve FOMC schedule (federalreserve.gov/monetarypolicy/fomccalendars.htm). [first day, second day]. 2027 dates are tentative per the Fed.
export const FOMC = [["2026-01-27", "2026-01-28"], ["2026-03-17", "2026-03-18"], ["2026-04-28", "2026-04-29"], ["2026-06-16", "2026-06-17"], ["2026-07-28", "2026-07-29"], ["2026-09-15", "2026-09-16"], ["2026-10-27", "2026-10-28"], ["2026-12-08", "2026-12-09"],
  ["2027-01-26", "2027-01-27"], ["2027-03-16", "2027-03-17"], ["2027-04-27", "2027-04-28"], ["2027-06-08", "2027-06-09"], ["2027-07-27", "2027-07-28"], ["2027-09-14", "2027-09-15"], ["2027-10-26", "2027-10-27"], ["2027-11-16", "2027-11-17"]];
const IMP = { high: "High", medium: "Medium", low: "Low" };
export function normalize(raw) { // Forex Factory row -> our row. Its timestamps already carry the US Eastern offset, so the clock text is Eastern time.
  const iso = String(raw && raw.date || ""), m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  const impact = IMP[String(raw && raw.impact || "").toLowerCase()];
  if (!m || !impact || !raw.title) return null;
  const allDay = m[2] === "00:00" && /^(all day|tentative)/i.test(String(raw.time || ""));
  return { d: m[1], t: allDay ? null : m[2], title: String(raw.title).slice(0, 120), country: String(raw.country || "").slice(0, 8), impact, forecast: String(raw.forecast || "").slice(0, 24), previous: String(raw.previous || "").slice(0, 24) };
}
export const fomcEvents = () => FOMC.flatMap(([a, b]) => [{ d: a, t: null, title: "FOMC meeting begins", country: "USD", impact: "Medium", forecast: "", previous: "" }, { d: b, t: "14:00", title: "FOMC interest rate decision", country: "USD", impact: "High", forecast: "", previous: "" }]);
const key = (e) => [e.d, e.t, e.country, e.title].join("|");
let store = { events: {}, updated: 0, lastError: null };
export function load() { try { store = { ...store, ...JSON.parse(fs.readFileSync(FILE(), "utf8")) }; } catch {} return store; }
function save() { try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(store)); } catch {} }
export async function refresh({ fetchFn = fetch, feeds = FEEDS, now = Date.now() } = {}) {
  let got = 0, err = null;
  for (const url of feeds) {
    try {
      const r = await fetchFn(url, { headers: { "User-Agent": "KashSniper/1.0 (economic calendar)" }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const rows = await r.json(); if (!Array.isArray(rows)) throw new Error("not a list");
      for (const raw of rows) { const e = normalize(raw); if (e) { store.events[key(e)] = e; got++; } }
    } catch (e) { err = String(e.message || e).slice(0, 80); } // next week's file is not always published yet; that is fine
  }
  const cut = new Date(now - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
  for (const k of Object.keys(store.events)) if (store.events[k].d < cut) delete store.events[k];
  if (got) { store.updated = now; store.lastError = null; save(); } else if (err) store.lastError = err;
  return { got, err };
}
export function month(ym) { // "YYYY-MM" -> all events that month, sorted
  const out = [...Object.values(store.events), ...fomcEvents()].filter((e) => e.d.startsWith(ym));
  const seen = new Set(); const rows = out.filter((e) => { const k = key(e); if (seen.has(k)) return false; seen.add(k); return true; });
  const rank = { High: 0, Medium: 1, Low: 2 };
  rows.sort((a, b) => a.d.localeCompare(b.d) || (a.t || "").localeCompare(b.t || "") || rank[a.impact] - rank[b.impact]);
  const ds = Object.values(store.events).map((e) => e.d).sort();
  return { events: rows, feedFrom: ds[0] || null, feedTo: ds[ds.length - 1] || null, updated: store.updated };
}
export function start() { load(); const go = () => refresh().catch(() => {}); go(); setInterval(go, 30 * 60 * 1000).unref?.(); }
