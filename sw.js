// Minimal service worker: makes the builder installable to the home screen.
// It never caches anything, so every visit always gets the latest builder, prices and stock.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
// consultants' order updates (🔔): shown like a WhatsApp message, a tap opens "ההזמנות שלי"
self.addEventListener("push", e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "נויה במתנה", { body: d.body || "", icon: "/img/icon-192.png?v=2", badge: "/img/icon-mask-192.png?v=2",
    dir: "rtl", lang: "he", tag: d.tag || undefined, renotify: true, vibrate: [120, 60, 120], data: { url: d.url || "/?mine=1" } }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close(); const url = new URL((e.notification.data && e.notification.data.url) || "/?mine=1", self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    const w = list.find(c => new URL(c.url).origin === self.location.origin && "focus" in c);
    if (w) { w.postMessage({ noya: "mine" }); return w.focus(); }
    return self.clients.openWindow(url); }));
});
