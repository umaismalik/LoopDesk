// LoopDesk service worker: shows laptop and phone notifications, even when LoopDesk is not open,
// and opens the right task when one is clicked. It does not cache pages.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : "" }; }
  event.waitUntil(show(data));
});

async function show(data) {
  // A chat message while LoopDesk is open and in front: the page shows it itself (or the chat is on
  // screen), so no second notification.
  if (data.kind === "chat") {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (windows.some((client) => client.focused && client.visibilityState === "visible")) return;
  }
  return self.registration.showNotification(data.title || "LoopDesk", {
    body: data.body || "",
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    tag: data.tag || undefined,
    renotify: !!data.tag,
    data: { url: data.url || "/" },
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "/", self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
    const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
    if (open) return open.navigate(url).then((client) => (client || open).focus()).catch(() => open.focus());
    return self.clients.openWindow(url);
  }));
});
