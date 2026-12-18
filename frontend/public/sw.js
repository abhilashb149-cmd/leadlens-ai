// LeadLens service worker: makes the app installable and opens the app shell offline.
// API responses (lead data) are never cached; pages are network-first so a new version shows at once.
const CACHE = "leadlens-shell-v2";
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(["/", "/manifest.webmanifest", "/icons/icon-192.png"])).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/")) return;
  if (e.request.mode === "navigate") {
    e.respondWith(fetch(e.request).then((r) => { const c = r.clone(); caches.open(CACHE).then((x) => x.put("/", c)); return r; })
      .catch(() => caches.match("/")));
    return;
  }
  if (u.pathname.startsWith("/assets/") || u.pathname.startsWith("/icons/")) {  // hashed, immutable files
    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((r) => {
      if (r.ok) { const c = r.clone(); caches.open(CACHE).then((x) => x.put(e.request, c)); }
      return r;
    })));
  }
});

// Sign-in approvals: a sign-in on another device sends this phone a notification with Approve / Deny.
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = {}; }
  if (d.kind === "login_approval") {
    const where = [d.device, d.location].filter(Boolean).join(" · ");
    e.waitUntil(self.registration.showNotification("Approve LeadLens sign-in?", {
      body: (where ? "Sign-in from " + where + ". " : "") + "Tap Approve only if this is you.",
      tag: "ll-approval-" + d.id, renotify: true, requireInteraction: true, icon: "/icons/icon-192.png", badge: "/icons/icon-192.png",
      data: { id: d.id, t: d.t }, actions: [{ action: "approve", title: "Approve" }, { action: "deny", title: "Deny" }],
    }));
  } else {
    e.waitUntil(self.registration.showNotification(d.title || "LeadLens", { body: d.body || "", icon: "/icons/icon-192.png", tag: d.tag || "ll-info", data: { url: d.url } }));
  }
});
self.addEventListener("notificationclick", (e) => {
  const d = e.notification.data || {};
  e.notification.close();
  if (!d.id || !d.t) { const u = typeof d.url === "string" && d.url.startsWith("/") && !d.url.startsWith("//") ? d.url : "/"; e.waitUntil(self.clients.openWindow(u)); return; }
  if (e.action === "approve" || e.action === "deny") {
    e.waitUntil(fetch("/api/auth/approvals/by-token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: d.id, t: d.t, decision: e.action }) })
      .then((r) => r.json().then((j) => ({ ok: r.ok, j })))
      .then(({ ok, j }) => self.registration.showNotification("LeadLens", { tag: "ll-approval-" + d.id,
        body: ok ? (e.action === "approve" ? "Sign-in approved." : "Sign-in denied. If that wasn't you, change your password.") : (j.message || j.detail || "This request has expired.") }))
      .catch(() => self.clients.openWindow("/approve?id=" + encodeURIComponent(d.id) + "&t=" + encodeURIComponent(d.t))));
    return;
  }
  e.waitUntil(self.clients.openWindow("/approve?id=" + encodeURIComponent(d.id) + "&t=" + encodeURIComponent(d.t)));
});
