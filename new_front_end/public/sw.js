/*
 * Legphel PMS — phone notifications (2026-12-01). Shows a notification when the hotel's server sends
 * one (an ask waiting for this person's answer), and opens the page it names when it is tapped.
 * It caches nothing: every page is read from the server as it is.
 */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let msg = { title: "Legphel PMS", body: "Something waits for your answer", url: "/m/approvals", tag: "ask" };
  try {
    if (event.data) msg = { ...msg, ...event.data.json() };
  } catch (e) {
    if (event.data) msg.body = event.data.text();
  }
  // The number on the app's icon: the asks waiting for this person's answer.
  const badge =
    typeof msg.badge === "number" && self.navigator && "setAppBadge" in self.navigator
      ? (msg.badge > 0 ? self.navigator.setAppBadge(msg.badge) : self.navigator.clearAppBadge()).catch(() => undefined)
      : Promise.resolve();
  event.waitUntil(
    Promise.all([
      badge,
      self.registration.showNotification(msg.title, {
        body: msg.body,
        tag: msg.tag,
        renotify: true,
        icon: "/icon-192.png",
        badge: "/badge-96.png",
        data: { url: msg.url || "/m/approvals" },
      }),
    ]),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/m/approvals";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      for (const w of wins) {
        if ("focus" in w) {
          w.navigate(url).catch(() => undefined);
          return w.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
