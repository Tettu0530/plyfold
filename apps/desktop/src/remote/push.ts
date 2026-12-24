// Notifications on this phone. The computer sends them through the phone maker's delivery service, encrypted for this
// phone. On an iPhone they exist only for the page on the Home Screen, and only after a tap asked for them
import { useCallback, useEffect, useState } from "react";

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

const save = async (subscription: PushSubscription | null, hello: boolean) => {
  const response = await fetch("/api/push", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ subscription: subscription?.toJSON() ?? null, hello }),
  });
  if (!response.ok) throw new Error(String(response.status));
};

/** Have a subscription this computer can send to. `hello` asks it for a first notification */
async function subscribe(hello: boolean) {
  const { pushManager } = await navigator.serviceWorker.ready;
  const response = await fetch("/api/push", { cache: "no-store" });
  if (!response.ok) throw new Error(String(response.status));
  const { key, endpoint } = (await response.json()) as { key: string; endpoint: string | null };
  const wanted = keyBytes(key);
  let subscription = await pushManager.getSubscription();
  // Made for another computer's key, or one the delivery service gave up on: neither gets anything
  if (subscription && (!sameKey(subscription.options.applicationServerKey, wanted) || subscription.endpoint !== endpoint)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
  if (hello || subscription.endpoint !== endpoint) await save(subscription, hello);
}

const now = (): Push => {
  if (!available()) return "unavailable";
  if (Notification.permission === "denied") return "blocked";
  return Notification.permission === "granted" && localStorage.getItem(WANTED) === "1" ? "on" : "off";
};

/** `live`: connected to the computer */
export function usePush(live: boolean) {
  const [push, setPush] = useState(now);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (available()) navigator.serviceWorker.register("/sw.js").catch(() => setPush("unavailable"));
  }, []);

  // The phone or the computer may have lost the subscription since
  useEffect(() => {
    if (live && now() === "on") subscribe(false).catch(() => {});
  }, [live]);

  const toggle = useCallback(async () => {
    setBusy(true);
    setFailed(false);
    try {
      if (now() === "on") {
        await save(null, false);
        localStorage.removeItem(WANTED);
        await (await (await navigator.serviceWorker.ready).pushManager.getSubscription())?.unsubscribe();
      } else if ((await Notification.requestPermission()) === "granted") {
        await subscribe(true);
        localStorage.setItem(WANTED, "1");
      }
    } catch {
      setFailed(true);
    }
    setPush(now());
    setBusy(false);
  }, []);

  return { push, busy, failed, toggle };
}

/** Tell the computer while this page is on screen, so it does not also notify */
export function useOnScreen(live: boolean) {
  useEffect(() => {
    if (!live) return;
    const tell = () => {
      const on = document.visibilityState === "visible";
      void fetch("/api/screen", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on }), keepalive: true }).catch(
        () => {},
      );
    };
    tell();
    const timer = setInterval(() => document.visibilityState === "visible" && tell(), ON_SCREEN_MS);
    document.addEventListener("visibilitychange", tell);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tell);
    };
  }, [live]);
}

/** The number on the app's icon */
export function useBadge(count: number | null) {
  useEffect(() => {
    if (count === null || !("setAppBadge" in navigator)) return;
    void (count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => {});
  }, [count]);
}
