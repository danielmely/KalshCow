// Economic calendar: official BLS and BEA release calendars (months ahead, US data), events from the free Forex Factory weekly feed (this week + next week, when published), saved on disk so past days stay
// visible, plus the Federal Reserve's published FOMC meeting dates. Times are US Eastern. Impact is High / Medium / Low.
import fs from "fs";
import path from "path";
const FEEDS = process.env.CAL_FEEDS ? process.env.CAL_FEEDS.split(",") : ["https://nfs.faireconomy.media/ff_calendar_thisweek.json", "https://nfs.faireconomy.media/ff_calendar_nextweek.json"];
const FILE = () => path.join(process.env.DATA_DIR || "./data", "calendar.json");
const KEEP_DAYS = 400;
// Federal Reserve FOMC schedule (federalreserve.gov/monetarypolicy/fomccalendars.htm). [first day, second day]. 2027 dates are tentative per the Fed.
export const FOMC = [["2026-01-27", "2026-01-28"], ["2026-03-17", "2026-03-18"], ["2026-04-28", "2026-04-29"], ["2026-06-16", "2026-06-17"], ["2026-07-28", "2026-07-29"], ["2026-09-15", "2026-09-16"], ["2026-10-27", "2026-10-28"], ["2026-12-08", "2026-12-09"],
  ["2027-01-26", "2027-01-27"], ["2027-03-16", "2027-03-17"], ["2027-04-27", "2027-04-28"], ["2027-06-08", "2027-06-09"], ["2027-07-27", "2027-07-28"], ["2027-09-14", "2027-09-15"], ["2027-10-26", "2027-10-27"], ["2027-11-16", "2027-11-17"]];
const ICS = process.env.CAL_ICS ? process.env.CAL_ICS.split(",").filter(Boolean) : ["https://www.bls.gov/schedule/news_release/bls.ics", "https://www.bea.gov/news/schedule/ics/online-calendar-subscription.ics"]; // official agency calendars: months ahead
const IMP = { high: "High", medium: "Medium", low: "Low" };
export function normalize(raw) { // Forex Factory row -> our row. Its timestamps already carry the US Eastern offset, so the clock text is Eastern time.
  const iso = String(raw && raw.date || ""), m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  const impact = IMP[String(raw && raw.impact || "").toLowerCase()];
  if (!m || !impact || !raw.title) return null;
  const allDay = m[2] === "00:00" && /^(all day|tentative)/i.test(String(raw.time || ""));
  return { d: m[1], t: allDay ? null : m[2], title: String(raw.title).slice(0, 120), country: String(raw.country || "").slice(0, 8), impact, forecast: String(raw.forecast || "").slice(0, 24), previous: String(raw.previous || "").slice(0, 24) };
}
// ---- official agency calendars (BLS and BEA iCalendar files) ----
const GROUPS = [["cpi", /consumer price|\bcpi\b/i], ["nfp", /employment situation|non-?farm/i], ["ppi", /producer price|\bppi\b/i], ["jolts", /job openings|jolts/i], ["gdp", /gross domestic product|\bgdp\b/i], ["pce", /personal income and outlays|\bpce\b/i]];
export const groupOf = (title) => { const g = GROUPS.find(([, re]) => re.test(title)); return g ? g[0] : null; };
export function impactOf(title) { // our own rule of thumb for market impact (the agencies do not rate their releases)
  const g = groupOf(title);
  if (g === "cpi" || g === "nfp" || g === "pce") return "High";
  if (g === "gdp") return /advance/i.test(title) ? "High" : "Medium";
  if (g === "ppi" || g === "jolts") return "Medium";
  if (/employment cost index|import and export price|retail sales|international trade in goods|real earnings|productivity and costs$/i.test(title)) return "Medium";
  return "Low";
}
const etParts = (ms) => { const f = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)); const g = (t) => f.find((x) => x.type === t).value; return { d: `${g("year")}-${g("month")}-${g("day")}`, t: `${g("hour")}:${g("minute")}` }; };
export function parseIcs(text, source = "") {
  const lines = String(text || "").replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n"), out = [];
  let cur = null;
  for (const ln of lines) {
    if (ln === "BEGIN:VEVENT") { cur = {}; continue; }
    if (ln === "END:VEVENT") {
      if (cur && cur.start && cur.title) {
        const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/.exec(cur.start);
        if (m) {
          let d, t;
          if (m[4] === undefined) { d = `${m[1]}-${m[2]}-${m[3]}`; t = null; } // all-day
          else if (m[7]) { const p = etParts(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])); d = p.d; t = p.t; } // UTC -> Eastern
          else { d = `${m[1]}-${m[2]}-${m[3]}`; t = `${m[4]}:${m[5]}`; } // already Eastern (BLS uses TZID=US-Eastern)
          const title = cur.title.replace(/\\([,;nN\\])/g, (_, c) => (c === "n" || c === "N" ? " " : c)).trim().slice(0, 140);
          out.push({ d, t, title, country: "USD", impact: impactOf(title), forecast: "", previous: "", src: source });
        }
      }
      cur = null; continue;
    }
    if (!cur) continue;
    const i = ln.indexOf(":"); if (i < 0) continue;
    const name = ln.slice(0, i).split(";")[0].toUpperCase(), val = ln.slice(i + 1);
    if (name === "DTSTART") cur.start = val.trim(); else if (name === "SUMMARY") cur.title = val;
  }
  return out;
}
export const fomcEvents = () => FOMC.flatMap(([a, b]) => [{ d: a, t: null, title: "FOMC meeting begins", country: "USD", impact: "Medium", forecast: "", previous: "" }, { d: b, t: "14:00", title: "FOMC interest rate decision", country: "USD", impact: "High", forecast: "", previous: "" }]);
const key = (e) => [e.d, e.t, e.country, e.title].join("|");
let store = { events: {}, official: {}, updated: 0, lastError: null };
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
  for (const url of ICS) {
    try {
      const r = await fetchFn(url, { headers: { "User-Agent": "KashSniper/1.0 (economic calendar)" }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const evs = parseIcs(await r.text(), /bls/i.test(url) ? "BLS" : /bea/i.test(url) ? "BEA" : "ICS");
      for (const e of evs) { store.official[key(e)] = e; got++; }
    } catch (e) { err = String(e.message || e).slice(0, 80); }
  }
  const cut = new Date(now - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
  for (const k of Object.keys(store.events)) if (store.events[k].d < cut) delete store.events[k];
  for (const k of Object.keys(store.official)) if (store.official[k].d < cut) delete store.official[k];
  if (got) { store.updated = now; store.lastError = null; save(); } else if (err) store.lastError = err;
  return { got, err };
}
export function month(ym) { // "YYYY-MM" -> all events that month, sorted
  const ff = Object.values(store.events), has = new Set(ff.filter((e) => e.country === "USD").map((e) => e.d + "|" + groupOf(e.title)).filter((k) => !k.endsWith("|null")));
  const official = Object.values(store.official || {}).filter((e) => { const g = groupOf(e.title); return !(g && has.has(e.d + "|" + g)); }); // Forex Factory already lists it (with forecast): skip the duplicate
  const out = [...ff, ...official, ...fomcEvents()].filter((e) => e.d.startsWith(ym));
  const seen = new Set(); const rows = out.filter((e) => { const k = key(e); if (seen.has(k)) return false; seen.add(k); return true; });
  const rank = { High: 0, Medium: 1, Low: 2 };
  rows.sort((a, b) => a.d.localeCompare(b.d) || (a.t || "").localeCompare(b.t || "") || rank[a.impact] - rank[b.impact]);
  const all = [...Object.values(store.events), ...Object.values(store.official || {})], dsAll = all.map((e) => e.d).sort();
  const ds = Object.values(store.events).map((e) => e.d).sort();
  return { events: rows, lastCheck: store.lastCheck || null, nextCheck: nextMidnightET(), feedFrom: ds[0] || null, feedTo: ds[ds.length - 1] || null, officialTo: dsAll[dsAll.length - 1] || null, updated: store.updated };
}
// Next 12:00 AM US Eastern (EST or EDT, whichever applies that night) after `now`, as a UTC millisecond time.
export function nextMidnightET(now = Date.now()) {
  const [y, m, d] = etParts(now).d.split("-").map(Number);
  for (const utcHour of [5, 4]) { // 05:00 UTC = midnight EST, 04:00 UTC = midnight EDT
    const ms = Date.UTC(y, m - 1, d + 1, utcHour, 0, 0);
    if (etParts(ms).t === "00:00" && ms > now) return ms;
  }
  return now + 24 * 3600000; // unreachable in practice
}
// Check for new events at startup and then every new day at 12:00 AM Eastern. If a check gets nothing (site down), retry every hour until it works.
// High-impact news on one Eastern calendar day. scope "us" = US (USD) events only (jobs, CPI, GDP, PCE, FOMC...); "all" = any country.
export function highEvents(d, scope = "us") {
  const all = [...Object.values(store.events), ...Object.values(store.official || {}), ...fomcEvents()];
  return all.filter((e) => e.d === d && e.impact === "High" && (scope === "all" || e.country === "USD")).sort((a, b) => (a.t || "").localeCompare(b.t || "")).map((e) => ({ t: e.t, title: e.title, country: e.country }));
}
export const todayET = (now = Date.now()) => etParts(now).d;
// Why trading is paused today under a news setting {on, scope}, or null.
export function newsReason(cfg, now = Date.now()) {
  if (!cfg || !cfg.on) return null;
  const ev = highEvents(todayET(now), cfg.scope === "all" ? "all" : "us");
  return ev.length ? "high-impact news today: " + ev.slice(0, 3).map((e) => (e.t ? e.t + " " : "") + e.country + " " + e.title).join("; ") : null;
}
export function start({ clock = () => Date.now(), refreshFn = refresh, setT = setTimeout } = {}) {
  load();
  const run = async (why) => {
    let ok = false;
    try { const r = await refreshFn(); ok = r.got > 0; } catch {}
    store.lastCheck = clock(); store.lastCheckWhy = why;
    if (!ok) { setT(() => run("retry"), 3600000).unref?.(); }
  };
  const arm = () => { const wait = Math.max(1000, nextMidnightET(clock()) - clock()); setT(() => { run("daily 12:00 AM ET"); arm(); }, wait).unref?.(); };
  run("startup"); arm();
}
