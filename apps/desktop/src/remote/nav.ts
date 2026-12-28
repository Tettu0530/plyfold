// Where the phone's page is. It lives in the address, so the phone's back gesture works and a notification can open a
// session (public/remote/sw.js opens "#<session>", or "#@<computer>/<session>" for a computer the page is not from)
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

/** Pages about a computer as a whole */
const ABOUT = ["new", "pair", "computer", "usage", "trash"] as const;
/** Pages of this phone's own */
const OWN = ["add", "theme", "language"] as const;

export type Route =
  | { page: "home" }
  /** add: pair with one more computer */
  | { page: (typeof OWN)[number] }
  /** pair: a computer to pair with again */
  | { page: (typeof ABOUT)[number]; computer: string }
  | { page: "session" | "changes"; computer: string; session: string };

const isOne = <T extends string>(of: readonly T[], name: string): name is T => (of as readonly string[]).includes(name);

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#/, "").split("/");
  const computer = parts[0].startsWith("@") ? decodeURIComponent(parts.shift()!.slice(1)) : "";
  const [first, second] = parts;
  if (!first) return { page: "home" };
  if (isOne(OWN, first)) return { page: first };
  if (isOne(ABOUT, first)) return { page: first, computer };
  return { page: second === "changes" ? "changes" : "session", computer, session: decodeURIComponent(first) };
}

export function routeHash(route: Route): string {
  if (route.page === "home") return "#";
  if (!("computer" in route)) return `#${route.page}`;
  const at = route.computer ? `#@${encodeURIComponent(route.computer)}/` : "#";
  if (!("session" in route)) return at + route.page;
  return `${at}${encodeURIComponent(route.session)}${route.page === "changes" ? "/changes" : ""}`;
}

/** push: a page over this one. pop: back to the one below */
type Move = "push" | "pop";

const wide = matchMedia("(min-width: 800px)");
const still = matchMedia("(prefers-reduced-motion: reduce)");

const listeners = new Set<() => void>();
/** The address that is drawn, which the browser's own can be ahead of while the old screen leaves */
let drawn = location.hash;
/** How many pages of the app are below this one */
const depth = () => (history.state as { depth?: number } | null)?.depth ?? 0;
let below = depth();

/** Draw what the address says. With `move`, the screens slide as they do in the phone's own apps */
function draw(move: Move | null) {
  below = depth();
  if (drawn === location.hash) return;
  const change = () => {
    drawn = location.hash;
    listeners.forEach((listener) => listener());
  };
  if (!move || wide.matches || still.matches || document.visibilityState !== "visible" || !("startViewTransition" in document)) return change();
  const root = document.documentElement;
  root.dataset.move = move;
  const sliding = document.startViewTransition(() => flushSync(change));
  const done = () => {
    // Another may have begun meanwhile
    if (current === sliding) delete root.dataset.move;
  };
  current = sliding;
  // Skipped (the app was left at that moment) is as good as done
  sliding.ready.catch(() => {});
  sliding.finished.then(done, done);
}
let current: ViewTransition | null = null;

window.addEventListener("popstate", (e) => {
  const move = depth() < below ? "pop" : "push";
  // The phone has slid them itself, under the finger
  draw((e as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition ? null : move);
});
window.addEventListener("hashchange", () => draw(null));

export function go(route: Route) {
  if (location.hash === routeHash(route)) return;
  // Marks a page reached from inside the app: going back from it is the phone's own back
  history.pushState({ depth: depth() + 1 }, "", routeHash(route));
  draw("push");
}

/** Go there instead of here: back skips this page */
export function replace(route: Route, move: Move | null = null) {
  history.replaceState(history.state, "", routeHash(route));
  draw(move);
}

/** `parent`: where back leads when the page was opened from outside, such as by a notification */
export function goBack(parent: Route) {
  if (depth() > 0) history.back();
  else replace(parent, "pop");
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const address = () => drawn;
export const useRoute = (): Route => parseRoute(useSyncExternalStore(subscribe, address));

const onWide = (listener: () => void) => {
  wide.addEventListener("change", listener);
  return () => wide.removeEventListener("change", listener);
};
/** Room for the list beside the open session: a tablet, or a large phone on its side */
export const useWide = () => useSyncExternalStore(onWide, () => wide.matches);
