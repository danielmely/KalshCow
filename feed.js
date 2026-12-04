// Per-user app feed (trades, results, bot stops, key problems). Stored in DATA_DIR/feed.json: { uid: [{ id, t, kind, text, read }] }.
import fs from "fs";
import path from "path";
const FILE = () => path.join(process.env.DATA_DIR || "./data", "feed.json");
let db = null, timer = null;
const load = () => { if (db) return db; try { db = JSON.parse(fs.readFileSync(FILE(), "utf8")) || {}; } catch { db = {}; } return db; };
const save = () => { clearTimeout(timer); timer = setTimeout(() => { try { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(db)); } catch {} }, 500); if (timer.unref) timer.unref(); };
export function add(uid, kind, text) {
  const d = load(), l = d[uid] || (d[uid] = []), id = (l.length ? l[l.length - 1].id : 0) + 1;
  l.push({ id, t: Date.now(), kind, text: String(text).slice(0, 300), read: false }); if (l.length > 300) l.splice(0, l.length - 300); save();
}
export const list = (uid, n = 100) => (load()[uid] || []).slice(-n).reverse();
export const unread = (uid) => (load()[uid] || []).filter((m) => !m.read).length;
export function markRead(uid) { const l = load()[uid]; if (!l) return 0; let n = 0; for (const m of l) if (!m.read) { m.read = true; n++; } if (n) save(); return n; }
export function drop(uid) { const d = load(); if (d[uid]) { delete d[uid]; save(); } }
