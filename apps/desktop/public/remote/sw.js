// Shows the notifications a paired computer sends (src/remote/push.ts turns them on). It keeps no pages
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let news = {};
  try {
    news = event.data.json();
  } catch {
    // Something must be shown for every push, or the phone stops taking them
  }
  const shown = self.registration.showNotification(news.title ?? "Plyfold", {
    body: news.body ?? "",
    icon: "/remote/icon.png",
    // One per session: the newest says where it stands
    tag: news.session ?? "plyfold",
    renotify: true,
    data: { session: news.session ?? null },
  });
  const badge = news.waiting > 0 ? self.navigator.setAppBadge?.(news.waiting) : undefined;
  event.waitUntil(Promise.all([shown, Promise.resolve(badge).catch(() => {})]));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const session = event.notification.data?.session;
  const open = async () => {
    const [page] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (!page) return self.clients.openWindow(session ? `/#${encodeURIComponent(session)}` : "/");
    if (session) page.postMessage({ open: session });
    return page.focus();
  };
  event.waitUntil(open());
});
