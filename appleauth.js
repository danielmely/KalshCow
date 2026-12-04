// Sign in with Apple: verifies the identity token (a JWT signed by Apple) that the iOS app sends after the native sign-in sheet.
import crypto from "crypto";
const ISS = "https://appleid.apple.com", KEYS_URL = "https://appleid.apple.com/auth/keys";
let cache = { t: 0, keys: null };
async function fetchKeys() {
  if (cache.keys && Date.now() - cache.t < 3600e3) return cache.keys;
  const r = await fetch(KEYS_URL); if (!r.ok) throw new Error("Could not reach Apple.");
  cache = { t: Date.now(), keys: (await r.json()).keys || [] }; return cache.keys;
}
const b64 = (s) => Buffer.from(s, "base64url");
// opts: { aud, nonce (the raw nonce the app generated), keys (for tests), now }
export async function verifyIdentityToken(token, opts = {}) {
  const aud = opts.aud || process.env.APPLE_BUNDLE_ID;
  if (!aud) return { ok: false, error: "Apple sign-in is not set up on the server yet." };
  const parts = String(token || "").split("."); if (parts.length !== 3) return { ok: false, error: "Bad Apple token." };
  let head, claims; try { head = JSON.parse(b64(parts[0]).toString()); claims = JSON.parse(b64(parts[1]).toString()); } catch { return { ok: false, error: "Bad Apple token." }; }
  if (head.alg !== "RS256") return { ok: false, error: "Bad Apple token." };
  let keys; try { keys = opts.keys || await fetchKeys(); } catch (e) { return { ok: false, error: e.message }; }
  const jwk = keys.find((k) => k.kid === head.kid); if (!jwk) return { ok: false, error: "Unknown Apple key." };
  let ok = false; try { ok = crypto.verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), crypto.createPublicKey({ key: jwk, format: "jwk" }), b64(parts[2])); } catch {}
  if (!ok) return { ok: false, error: "Apple token did not verify." };
  const now = Math.floor((opts.now || Date.now()) / 1000);
  if (claims.iss !== ISS) return { ok: false, error: "Wrong Apple issuer." };
  if (claims.aud !== aud) return { ok: false, error: "This Apple token is for another app." };
  if (!claims.exp || claims.exp < now) return { ok: false, error: "Apple token expired. Try again." };
  if (opts.nonce !== undefined) { const want = crypto.createHash("sha256").update(String(opts.nonce)).digest("hex"); if (claims.nonce !== want && claims.nonce !== String(opts.nonce)) return { ok: false, error: "Apple sign-in check failed. Try again." }; }
  if (!claims.sub) return { ok: false, error: "Bad Apple token." };
  const ev = claims.email_verified === true || claims.email_verified === "true";
  return { ok: true, sub: String(claims.sub), email: claims.email ? String(claims.email).toLowerCase() : "", emailVerified: ev };
}
