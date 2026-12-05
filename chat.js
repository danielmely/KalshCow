// Chat lobbies: North America, Europe and Asia, text only. Messages are kept in memory and in a small file per lobby.
import fs from "fs";
import path from "path";
import crypto from "crypto";
export const ROOMS = [["help", "Help & Questions", "🙋"], ["na", "North America", "🌎"], ["eu", "Europe", "🌍"], ["as", "Asia", "🌏"]];
const KEEP = 200, MAXLEN = 300;
const dir = () => process.env.DATA_DIR || "./data";
const rooms = Object.fromEntries(ROOMS.map((r) => [r[0], []]));
let seq = 1;
const idHash = (uid) => crypto.createHash("sha256").update("chat|" + uid).digest("hex").slice(0, 10);
const file = (r) => path.join(dir(), "chat-" + r + ".jsonl");
export function load() {
  for (const [r] of ROOMS) { try { for (const l of fs.readFileSync(file(r), "utf8").split("\n").slice(-KEEP * 2)) if (l) { const m = JSON.parse(l); if (m.del) { const i = rooms[r].findIndex((x) => x.id === m.del); if (i >= 0) rooms[r].splice(i, 1); } else if (m.lk) { const x = rooms[r].find((y) => y.id === m.lk); if (x) { x.lk = (x.lk || []).filter((h) => h !== m.h); if (m.on) x.lk.push(m.h); } } else { rooms[r].push(m); seq = Math.max(seq, m.id + 1); } } rooms[r] = rooms[r].slice(-KEEP); } catch {} }
}
const append = (r, o) => { try { fs.mkdirSync(dir(), { recursive: true }); fs.appendFileSync(file(r), JSON.stringify(o) + "\n"); } catch (e) { console.error("chat:", e.message); } };
// No links, websites, emails or invite handles in chat (text only; there is no photo/video upload at all).
const TLD = "com|net|org|io|co|me|app|xyz|info|biz|us|uk|ly|gg|tv|to|link|site|online|ai|dev|ru|cn|de|fr|es|it|nl|ca|au|in|jp|br|mx|top|club|shop|store|live|vip|cc|ws|fm|sh|so|gl|gd|bit|click|page|cloud|tech|fun|pro|world|today|news|win|bet";
export const hasLink = (t) => { const x = String(t).normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, "").toLowerCase();
  return /(https?|ftp|mailto|data|file|tg|ws)\s*:/.test(x) || /\bwww\s*\./.test(x) || /\/\//.test(x) || /@[a-z0-9_]{3,}/.test(x) || new RegExp("[a-z0-9-]\\s{0,2}(\\.|\\(dot\\)|\\[dot\\]|\\bdot\\b)\\s{0,2}(" + TLD + ")\\b").test(x) || /\b(t\.me|bit\.ly|discord\.gg)\b/.test(x); };
const likeT = new Map();
const last = new Map(); // uid -> recent send times
export function mount(app, users, wrap) {
  load();
  const pub = (m) => ({ id: m.id, t: m.t, name: m.name, since: m.since, h: m.h, admin: !!m.admin, text: m.text, lk: (m.lk || []).length, re: m.re || null });
  app.get("/api/chat/rooms", users.requireUser, (req, res) => {
    const now = Date.now();
    res.json({ profile: users.chatProfile(req.uid), rooms: ROOMS.map(([id, name, emoji]) => ({ id, name, emoji, active: new Set(rooms[id].filter((m) => now - m.t < 3600e3).map((m) => m.h)).size, last: rooms[id].length ? rooms[id][rooms[id].length - 1].t : null })) });
  });
  app.post("/api/chat/name", users.requireUser, (req, res) => { const r = users.setChatName(req.uid, req.body && req.body.name); res.status(r.error ? 400 : 200).json(r); });
  app.get("/api/chat/room/:room", users.requireUser, (req, res) => {
    const r = rooms[req.params.room]; if (!r) return res.status(404).json({ error: "No such lobby." });
    const after = Number(req.query.after) || 0;
    const me = idHash(req.uid), lk = {}; for (const m of r.slice(-100)) if (m.lk && m.lk.length) lk[m.id] = [m.lk.length, m.lk.includes(me) ? 1 : 0];
    res.json({ me, msgs: r.filter((m) => m.id > after).slice(-100).map(pub), lk });
  });
  app.post("/api/chat/room/:room", users.requireUser, (req, res) => {
    const room = req.params.room, r = rooms[room]; if (!r) return res.status(404).json({ error: "No such lobby." });
    const pr = users.chatProfile(req.uid); if (!pr || !pr.name) return res.status(400).json({ error: "Pick a chat name first.", needName: true });
    const text = String((req.body && req.body.text) || "").replace(/\s+/g, " ").trim().slice(0, MAXLEN);
    if (!text) return res.status(400).json({ error: "Type a message." });
    if (hasLink(text)) return res.status(400).json({ error: "Links and websites aren't allowed in chat." });
    const now = Date.now(), a = (last.get(req.uid) || []).filter((t) => now - t < 60000);
    if (a.length && now - a[a.length - 1] < 2000) return res.status(429).json({ error: "Slow down a little." });
    if (a.length >= 15) return res.status(429).json({ error: "Too many messages. Wait a minute." });
    a.push(now); last.set(req.uid, a);
    const m = { id: seq++, t: now, room, uid: req.uid, h: idHash(req.uid), name: pr.name, since: pr.since, admin: users.isOwner(req.uid), text, lk: [] };
    const rid = Number(req.body && req.body.reply), q = rid && r.find((x) => x.id === rid); if (q) m.re = { id: q.id, name: q.name, text: q.text.slice(0, 80) };
    r.push(m); if (r.length > KEEP) r.shift(); append(room, m);
    res.json({ ok: true, msg: pub(m) });
  });
  app.post("/api/chat/like", users.requireUser, (req, res) => {
    const b = req.body || {}, r = rooms[b.room], m = r && r.find((x) => x.id === Number(b.id)); if (!m) return res.status(404).json({ error: "Message not found." });
    const h = idHash(req.uid), now = Date.now(), a = (likeT.get(req.uid) || []).filter((t) => now - t < 10000); if (a.length >= 12) return res.status(429).json({ error: "Slow down a little." }); a.push(now); likeT.set(req.uid, a);
    m.lk = m.lk || []; const on = !m.lk.includes(h); m.lk = m.lk.filter((x) => x !== h); if (on) m.lk.push(h);
    append(b.room, { lk: m.id, h, on }); res.json({ ok: true, n: m.lk.length, on });
  });
  app.post("/api/chat/report", users.requireUser, (req, res) => {
    const b = req.body || {}, r = rooms[b.room], m = r && r.find((x) => x.id === Number(b.id)); if (!m) return res.status(404).json({ error: "Message not found." });
    try { fs.mkdirSync(dir(), { recursive: true }); fs.appendFileSync(path.join(dir(), "chat-reports.jsonl"), JSON.stringify({ t: Date.now(), by: req.uid, room: b.room, msg: m }) + "\n"); } catch {}
    res.json({ ok: true });
  });
  app.post("/api/chat/delete", users.requireOwner, (req, res) => {
    const b = req.body || {}, r = rooms[b.room]; if (!r) return res.status(404).json({ error: "No such lobby." });
    const i = r.findIndex((x) => x.id === Number(b.id)); if (i >= 0) { r.splice(i, 1); append(b.room, { del: Number(b.id) }); }
    res.json({ ok: true });
  });
}
export const dropUser = (uid) => { for (const [r] of ROOMS) { const n = rooms[r].length; rooms[r] = rooms[r].filter((m) => m.uid !== uid); if (rooms[r].length !== n) { try { fs.writeFileSync(file(r), rooms[r].map((m) => JSON.stringify(m)).join("\n") + "\n"); } catch {} } } };
