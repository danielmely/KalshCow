// Admin lock: a password (Railway variable ADMIN_PASSWORD) unlocks the controls that will one day touch real money.
// No password set = locked for everyone. Tokens are signed, expire after 12 hours, and are checked on the server.
import crypto from "crypto";
const TTL = 12 * 3600 * 1000;
const secret = () => crypto.createHash("sha256").update("kalshcow-admin|" + (process.env.ADMIN_PASSWORD || "")).digest();
const sign = (p) => crypto.createHmac("sha256", secret()).update(p).digest("base64url");
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
export const adminConfigured = () => !!process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.length >= 8;
export function makeToken(now = Date.now()) { const p = String(now + TTL); return p + "." + sign(p); }
export function tokenOk(tok, now = Date.now()) {
  if (!adminConfigured() || typeof tok !== "string") return false;
  const [p, sig] = tok.split(".");
  return !!p && !!sig && /^\d+$/.test(p) && Number(p) > now && same(sig, sign(p));
}
const tries = new Map(); // ip -> [timestamps]; five wrong passwords a minute, then wait
export function login(password, ip, now = Date.now()) {
  if (!adminConfigured()) return { ok: false, error: "No admin password is set on the server (needs ADMIN_PASSWORD, at least 8 characters)." };
  const t = (tries.get(ip) || []).filter((x) => now - x < 60000);
  if (t.length >= 5) return { ok: false, error: "Too many tries. Wait a minute." };
  if (!same(crypto.createHash("sha256").update(String(password || "")).digest("hex"), crypto.createHash("sha256").update(process.env.ADMIN_PASSWORD).digest("hex"))) { t.push(now); tries.set(ip, t); return { ok: false, error: "Wrong password." }; }
  tries.delete(ip);
  return { ok: true, token: makeToken(now), expires: now + TTL };
}
export const requireAdmin = (req, res, next) => (tokenOk(req.get("x-admin")) ? next() : res.status(401).json({ error: "Admin unlock needed." }));
