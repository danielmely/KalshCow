// Chat lobbies: one per continent, text only. Messages are kept in memory and in a small file per lobby.
import fs from "fs";
import path from "path";
import crypto from "crypto";
export const ROOMS = [["na", "North America", "🌎"], ["sa", "South America", "🌎"], ["eu", "Europe", "🌍"], ["af", "Africa", "🌍"], ["as", "Asia", "🌏"], ["oc", "Oceania", "🌏"]];
const KEEP = 200, MAXLEN = 300;
const dir = () => process.env.DATA_DIR || "./data";
const rooms = Object.fromEntries(ROOMS.map((r) => [r[0], []]));
let seq = 1;
const idHash = (uid) => crypto.createHash("sha256").update("chat|" + uid).digest("hex").slice(0, 10);
const file = (r) => path.join(dir(), "chat-" + r + ".jsonl");
export function load() {
  for (const [r] of ROOMS) { try { for (const l of fs.readFileSync(file(r), "utf8").split("\n").slice(-KEEP * 2)) if (l) { const m = JSON.parse(l); if (m.del) { const i = rooms[r].findIndex((x) => x.id === m.del); if (i >= 0) rooms[r].splice(i, 1); } else { rooms[r].push(m); seq = Math.max(seq, m.id + 1); } } rooms[r] = rooms[r].slice(-KEEP); } catch {} }
}
const append = (r, o) => { try { fs.mkdirSync(dir(), { recursive: true }); fs.appendFileSync(file(r), JSON.stringify(o) + "\n"); } catch (e) { console.error("chat:", e.message); } };
const last = new Map(); // uid -> recent send times
export function mount(app, users, wrap) {
  load();
  const pub = (m) => ({ id: m.id, t: m.t, name: m.name, since: m.since, h: m.h, admin: !!m.admin, text: m.text });
  app.get("/api/chat/rooms", users.requireUser, (req, res) => {
    const now = Date.now();
    res.json({ profile: users.chatProfile(req.uid), rooms: ROOMS.map(([id, name, emoji]) => ({ id, name, emoji, active: new Set(rooms[id].filter((m) => now - m.t < 3600e3).map((m) => m.h)).size, last: rooms[id].length ? rooms[id][rooms[id].length - 1].t : null })) });
  });
  app.post("/api/chat/name", users.requireUser, (req, res) => { const r = users.setChatName(req.uid, req.body && req.body.name); res.status(r.error ? 400 : 200).json(r); });
  app.get("/api/chat/room/:room", users.requireUser, (req, res) => {
    const r = rooms[req.params.room]; if (!r) return res.status(404).json({ error: "No such lobby." });
    const after = Number(req.query.after) || 0;
    res.json({ me: idHash(req.uid), msgs: r.filter((m) => m.id > after).slice(-100).map(pub) });
  });
  app.post("/api/chat/room/:room", users.requireUser, (req, res) => {
    const room = req.params.room, r = rooms[room]; if (!r) return res.status(404).json({ error: "No such lobby." });
    const pr = users.chatProfile(req.uid); if (!pr || !pr.name) return res.status(400).json({ error: "Pick a chat name first.", needName: true });
    const text = String((req.body && req.body.text) || "").replace(/\s+/g, " ").trim().slice(0, MAXLEN);
    if (!text) return res.status(400).json({ error: "Type a message." });
    const now = Date.now(), a = (last.get(req.uid) || []).filter((t) => now - t < 60000);
    if (a.length && now - a[a.length - 1] < 2000) return res.status(429).json({ error: "Slow down a little." });
    if (a.length >= 15) return res.status(429).json({ error: "Too many messages. Wait a minute." });
    a.push(now); last.set(req.uid, a);
    const m = { id: seq++, t: now, room, uid: req.uid, h: idHash(req.uid), name: pr.name, since: pr.since, admin: users.isOwner(req.uid), text };
    r.push(m); if (r.length > KEEP) r.shift(); append(room, m);
    res.json({ ok: true, msg: pub(m) });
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
