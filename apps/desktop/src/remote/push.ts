// Notifications on this phone. Each computer sends its own through the phone maker's delivery service, encrypted for this
// phone. On an iPhone they exist only for the page on the Home Screen, and only after a tap asked for them
import { useCallback, useEffect, useMemo, useState } from "react";

import { read, write } from "./send";

/** unavailable: this browser has none. blocked: turned off for this page in the phone's settings */
export type Push = "unavailable" | "blocked" | "off" | "on";

const WANTED = "plyfold.remote.push";
const ON_SCREEN_MS = 10_000;

const available = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

export function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  const text = atob(key.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

export function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const bytes = new Uint8Array(a);
  return bytes.length === b.length && bytes.every((x, i) => x === b[i]);
}

/** A subscription belongs to one sender's key, and a service worker's registration has one subscription. So each computer
 * has a registration, told apart by its scope (public/remote/sw.js reads it back) */
const scopeOf = (computer: string) => (computer ? `/pc/${encodeURIComponent(computer)}/` : "/");

async function registrationFor(computer: string): Promise<ServiceWorkerRegistration> {
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: scopeOf(computer) });
  const starting = registration.active ? null : (registration.installing ?? registration.waiting);
  if (starting)
    await new Promise<void>((done, fail) => {
      const look = () => (starting.state === "activated" ? done() : starting.state === "redundant" && fail(new Error("redundant")));
      starting.addEventListener("statechange", look);
      look();
    });
  return registration;
}

const save = async (computer: string, subscription: PushSubscription | null, hello: boolean) => {
  const response = await write(computer, "/api/push", { subscription: subscription?.toJSON() ?? null, hello });
  if (!response.ok) throw new Error(String(response.status));
};

/** Have a subscription this computer can send to. `hello` asks it for a first notification */
async function subscribe(computer: string, hello: boolean) {
  const { pushManager } = await registrationFor(computer);
  const response = await read(computer, "/api/push");
  if (!response.ok) throw new Error(String(response.status));
  const { key, endpoint } = (await response.json()) as { key: string; endpoint: string | null };
  const wanted = keyBytes(key);
  let subscription = await pushManager.getSubscription();
  // Made for another key, or one the delivery service gave up on: neither gets anything
  if (subscription && (!sameKey(subscription.options.applicationServerKey, wanted) || subscription.endpoint !== endpoint)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
  if (hello || subscription.endpoint !== endpoint) await save(computer, subscription, hello);
}

/** Works without the computer too: what it still sends then arrives nowhere */
async function unsubscribe(computer: string) {
  const registration = await navigator.serviceWorker.getRegistration(scopeOf(computer));
  // Asked for a scope that has none, the browser gives the one around it
  if (!registration || new URL(registration.scope).pathname !== scopeOf(computer)) return;
  await (await registration.pushManager?.getSubscription())?.unsubscribe();
  if (computer) await registration.unregister();
}

/** Take a computer off this phone */
export async function leave(computer: string) {
  await Promise.allSettled([write(computer, "/api/leave", {}), available() ? unsubscribe(computer) : null, countFor(computer, 0)]);
}

const now = (): Push => {
  if (!available()) return "unavailable";
  if (Notification.permission === "denied") return "blocked";
  return Notification.permission === "granted" && localStorage.getItem(WANTED) === "1" ? "on" : "off";
};

/** `live`: the computers it is connected to. One switch turns them all on or off */
export function usePush(live: string[]) {
  const [push, setPush] = useState(now);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const key = live.join(" ");

  useEffect(() => {
    // Also keeps the page for when its computer is asleep, so it is wanted without notifications too
    navigator.serviceWorker
      ?.register("/sw.js")
      .then(() => navigator.serviceWorker.ready)
      .then(({ active }) => active?.postMessage({ keep: performance.getEntriesByType("resource").map((r) => r.name) }))
      .catch(() => setPush("unavailable"));
  }, []);

  // The phone or a computer may have lost the subscription since, or the computer is new here
  useEffect(() => {
    if (now() === "on") for (const computer of key ? key.split(" ").map(fromKey) : []) subscribe(computer, false).catch(() => {});
  }, [key]);

  const toggle = useCallback(async () => {
    const computers = key ? key.split(" ").map(fromKey) : [];
    setBusy(true);
    setFailed(false);
    try {
      if (now() === "on") {
        localStorage.removeItem(WANTED);
        await Promise.allSettled(computers.map((c) => save(c, null, false)));
        for (const registration of await navigator.serviceWorker.getRegistrations()) await (await registration.pushManager.getSubscription())?.unsubscribe();
      } else if ((await Notification.requestPermission()) === "granted") {
        // One notification shows that they arrive. The others are tried again whenever they connect
        const [first, ...others] = computers;
        await subscribe(first, true);
        localStorage.setItem(WANTED, "1");
        await Promise.allSettled(others.map((c) => subscribe(c, false)));
      }
    } catch {
      setFailed(true);
    }
    setPush(now());
    setBusy(false);
  }, [key]);

  return useMemo(() => ({ push, busy, failed, toggle }), [push, busy, failed, toggle]);
}

/** This page's own computer has an empty id, which a joined list would lose */
export const toKey = (computer: string) => computer || "own";
const fromKey = (key: string) => (key === "own" ? "" : key);

/** Tell the computer while this page is on screen, so it does not also notify */
export function useOnScreen(computer: string, live: boolean) {
  useEffect(() => {
    if (!live) return;
    const tell = () => void write(computer, "/api/screen", { on: document.visibilityState === "visible" }, true).catch(() => {});
    tell();
    const timer = setInterval(() => document.visibilityState === "visible" && tell(), ON_SCREEN_MS);
    document.addEventListener("visibilitychange", tell);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tell);
    };
  }, [computer, live]);
}

/** What waits on each computer, where the service worker finds it: a notification knows only its own computer's */
async function countFor(computer: string, count: number) {
  if (!("caches" in window)) return;
  await (await caches.open("plyfold-counts")).put(`/count${scopeOf(computer)}`, new Response(String(count)));
}

/** The number on the app's icon. `counts`: of the computers that have said, by id */
export function useBadge(counts: Record<string, number>) {
  const text = JSON.stringify(counts);
  useEffect(() => {
    const all = Object.entries(JSON.parse(text) as Record<string, number>);
    if (!all.length) return;
    const total = all.reduce((sum, [, count]) => sum + count, 0);
    for (const [computer, count] of all) countFor(computer, count).catch(() => {});
    if ("setAppBadge" in navigator) void (total > 0 ? navigator.setAppBadge(total) : navigator.clearAppBadge()).catch(() => {});
  }, [text]);
}
