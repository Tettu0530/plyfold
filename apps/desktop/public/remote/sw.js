// Shows the notifications paired computers send (src/remote/push.ts turns them on), one registration for each, and keeps
// the page for when the computer it is from is asleep: the others can still be reached then
const PAGE = "plyfold-page";
const COUNTS = "plyfold-counts";
/** Longer than this and it opens as it last was: an app does not start with a blank screen */
const ANSWER_MS = 1000;

/** The computer this registration is for. Empty: the one the page is from */
const scope = new URL(self.registration.scope).pathname;
const computer = scope === "/" ? "" : decodeURIComponent(scope.split("/")[2] ?? "");

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

const ours = (url) => url.origin === self.location.origin && !url.pathname.startsWith("/api/");
/** Built files carry a hash in their names, and never change */
const built = (url) => url.pathname.startsWith("/assets/");

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || !ours(url)) return;
  event.respondWith(built(url) ? kept(event.request) : fresh(event.request, url));
});

async function kept(request) {
  const cache = await caches.open(PAGE);
  const found = await cache.match(request, { ignoreVary: true });
  if (found) return found;
  const answer = await fetch(request);
  if (answer.ok) await cache.put(request, answer.clone());
  return answer;
}

/** The files a page names */
const named = (text) => [...text.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(([, path]) => new URL(path, self.location.origin).href);

/** Drop what the version before used. `now`: the page that is opened */
async function tidy(cache, now) {
  const wanted = new Set(named(now));
  for (const old of await cache.keys()) if (built(new URL(old.url)) && !wanted.has(old.url)) await cache.delete(old);
}

/** From the computer, or as it last was when nothing comes back in time. A sleeping computer does not refuse, it is silent */
async function fresh(request, url) {
  const cache = await caches.open(PAGE);
  const page = url.pathname;
  /** The page as it last was is on the screen */
  let gave = false;
  const asked = fetch(request).then(async (answer) => {
    // Tailscale answers for a computer whose Plyfold is not running
    if (!answer.ok) throw new Error(String(answer.status));
    if (page === "/") {
      const text = await answer.clone().text();
      const before = await (await cache.match(page, { ignoreVary: true }))?.text();
      if (before && before !== text) {
        // A new version. While the one before is on the screen it still loads its own files, so both are kept, and the
        // new one has to be whole before it is what opens next
        if (gave) await Promise.all(named(text).map((file) => kept(new Request(file))));
        else await tidy(cache, text);
      }
    }
    await cache.put(page, answer.clone());
    return answer;
  });
  const late = new Promise((_, fail) => setTimeout(() => fail(new Error("late")), ANSWER_MS));
  try {
    return await Promise.race([asked, late]);
  } catch {
    const last = await cache.match(page, { ignoreVary: true });
    if (!last) return asked;
    gave = true;
    asked.catch(() => {});
    return last;
  }
}

self.addEventListener("message", (event) => {
  // What the page loaded before this was looking
  const keep = event.data?.keep;
  if (!Array.isArray(keep)) return;
  const files = keep.map((name) => new URL(name)).filter((url) => ours(url) && built(url));
  event.waitUntil(Promise.allSettled([...files.map((url) => kept(new Request(url))), fresh(new Request("/"), new URL("/", self.location.origin))]));
});

/** The number on the app's icon is of all computers, and this one knows its own */
async function badge(waiting) {
  const cache = await caches.open(COUNTS);
  await cache.put(`/count${scope}`, new Response(String(waiting)));
  const counts = await Promise.all((await cache.keys()).map(async (key) => Number(await (await cache.match(key))?.text()) || 0));
  await self.navigator.setAppBadge?.(counts.reduce((sum, count) => sum + count, 0));
}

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
  event.waitUntil(Promise.all([shown, badge(news.waiting ?? 0).catch(() => {})]));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const session = event.notification.data?.session;
  // As src/remote/nav.ts writes it
  const at = computer ? `@${encodeURIComponent(computer)}/` : "";
  const open = async () => {
    const [page] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (!page) return self.clients.openWindow(session ? `/#${at}${encodeURIComponent(session)}` : "/");
    if (session) page.postMessage({ open: session, computer });
    return page.focus();
  };
  event.waitUntil(open());
});
