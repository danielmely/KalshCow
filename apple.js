// Verifies Apple App Store signed data (StoreKit 2 transactions and App Store Server Notifications V2).
// Both are JWS tokens (ES256) whose header carries an x5c certificate chain: leaf -> Apple intermediate -> Apple Root CA - G3.
// We check: the chain links up by signature, the last certificate IS Apple Root CA - G3 (pinned SHA-256 fingerprint), Apple's marker
// extensions are on the leaf and intermediate, and the payload signature verifies with the leaf key. Nothing here trusts the client.
import crypto from "crypto";

// Apple Root CA - G3 SHA-256 fingerprint, from Apple's published root certificate list.
export const APPLE_ROOT_G3_SHA256 = "63343ABFB89A6A03EBB57E9B3F5FA7BE7C4F5C756F3017B3A8C488C3653E9179";
const OID_LEAF = Buffer.from("060A2A864886F76364060B01", "hex"); // 1.2.840.113635.100.6.11.1 (App Store receipt signing)
const OID_INTERMEDIATE = Buffer.from("060A2A864886F76364060201", "hex"); // 1.2.840.113635.100.6.2.1 (WWDR intermediate)

const b64u = (s) => Buffer.from(s, "base64url");
export function decodeJws(jws) {
  const parts = String(jws || "").split(".");
  if (parts.length !== 3) throw new Error("not a JWS");
  return { header: JSON.parse(b64u(parts[0]).toString("utf8")), payload: JSON.parse(b64u(parts[1]).toString("utf8")), signingInput: parts[0] + "." + parts[1], sig: b64u(parts[2]) };
}

export function verifyJws(jws, { rootFp = (process.env.NODE_ENV === "test" && process.env.APPLE_ROOT_FP_TEST) || APPLE_ROOT_G3_SHA256, now = Date.now(), skipMarkers = false } = {}) {
  const { header, payload, signingInput, sig } = decodeJws(jws);
  if (header.alg !== "ES256" || !Array.isArray(header.x5c) || header.x5c.length !== 3) throw new Error("unexpected JWS header");
  const [leaf, inter, root] = header.x5c.map((c) => new crypto.X509Certificate(Buffer.from(c, "base64")));
  if (root.fingerprint256.replace(/:/g, "").toUpperCase() !== rootFp.toUpperCase()) throw new Error("not signed by Apple Root CA - G3");
  if (!root.verify(root.publicKey) || !inter.verify(root.publicKey) || !leaf.verify(inter.publicKey)) throw new Error("certificate chain does not verify");
  if (!skipMarkers && (!leaf.raw.includes(OID_LEAF) || !inter.raw.includes(OID_INTERMEDIATE))) throw new Error("certificates are not Apple App Store certificates");
  const t = new Date(now);
  for (const c of [leaf, inter, root]) if (new Date(c.validFrom) > t || new Date(c.validTo) < t) throw new Error("certificate expired");
  if (!crypto.verify("sha256", Buffer.from(signingInput), { key: leaf.publicKey, dsaEncoding: "ieee-p1363" }, sig)) throw new Error("bad signature");
  return payload;
}

// A signed transaction -> what we need to know about the subscription, or throws.
export function subscriptionFromTransaction(jws, { bundleId = process.env.APPLE_BUNDLE_ID, productId = process.env.APPLE_PRODUCT_ID, ...opts } = {}) {
  const t = verifyJws(jws, opts);
  if (bundleId && t.bundleId !== bundleId) throw new Error("wrong app (bundle id)");
  if (productId && t.productId !== productId) throw new Error("wrong product");
  return { productId: t.productId, originalTransactionId: String(t.originalTransactionId || ""), transactionId: String(t.transactionId || ""), expires: Number(t.expiresDate) || 0, revoked: !!t.revocationDate, environment: t.environment || null, appToken: t.appAccountToken ? String(t.appAccountToken).toLowerCase() : null };
}

// App Store Server Notification V2: signedPayload -> {type, subtype, sub}
export function subscriptionFromNotification(signedPayload, opts = {}) {
  const n = verifyJws(signedPayload, opts), d = n.data || {};
  if (!d.signedTransactionInfo) return { type: n.notificationType, subtype: n.subtype, sub: null };
  return { type: n.notificationType, subtype: n.subtype, sub: subscriptionFromTransaction(d.signedTransactionInfo, opts) };
}
