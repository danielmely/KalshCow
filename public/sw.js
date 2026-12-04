// Keeps fonts and logos on the phone (cache-first) and the page shell as a fallback when the network is weak or gone (network-first). Never touches /api.
const V = "kc-v1", PRE = ["/logo.png?v=2", "/logo-full.png", "/fonts/nunito-latin-400-normal.woff2", "/fonts/nunito-latin-600-normal.woff2", "/fonts/nunito-latin-700-normal.woff2", "/fonts/nunito-latin-800-normal.woff2", "/fonts/nunito-latin-900-normal.woff2", "/fonts/press-start-2p.woff2"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(PRE)).catch(() => {})); self.skipWaiting(); });
self.addEventListener("activate", (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/")) return;
  if (u.pathname.startsWith("/fonts/") || u.pathname.startsWith("/logo")) { e.respondWith(caches.match(r).then((m) => m || fetch(r).then((n) => { const c = n.clone(); caches.open(V).then((x) => x.put(r, c)); return n; }))); return; }
  e.respondWith(fetch(r).then((n) => { if (n.ok) { const c = n.clone(); caches.open(V).then((x) => x.put(r, c)); } return n; }).catch(() => caches.match(r).then((m) => m || caches.match("/"))));
});
