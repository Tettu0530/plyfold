// Where the phone's page is. It lives in the address, so the phone's back gesture works and a notification can open a
// session (public/remote/sw.js opens "#<session>", or "#@<computer>/<session>" for a computer the page is not from)
import { useSyncExternalStore } from "react";

export type Route =
  | { page: "home" }
  /** Pair with one more computer */
  | { page: "add" }
  /** `computer`: one to pair with again */
  | { page: "pair"; computer: string }
  | { page: "new"; computer: string }
  | { page: "session" | "changes"; computer: string; session: string };

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#/, "").split("/");
  const computer = parts[0].startsWith("@") ? decodeURIComponent(parts.shift()!.slice(1)) : "";
  const [first, second] = parts;
  if (!first) return { page: "home" };
  if (first === "add") return { page: "add" };
  if (first === "new" || first === "pair") return { page: first, computer };
  return { page: second === "changes" ? "changes" : "session", computer, session: decodeURIComponent(first) };
}

export function routeHash(route: Route): string {
  if (route.page === "home") return "#";
  if (route.page === "add") return "#add";
  const at = route.computer ? `#@${encodeURIComponent(route.computer)}/` : "#";
  if (route.page === "new" || route.page === "pair") return at + route.page;
  return `${at}${encodeURIComponent(route.session)}${route.page === "changes" ? "/changes" : ""}`;
}

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

export function go(route: Route) {
  if (location.hash === routeHash(route)) return;
  // Marks a page reached from inside the app: going back from it is the phone's own back
  history.pushState({ inside: true }, "", routeHash(route));
  changed();
}

/** Go there instead of here: back skips this page */
export function replace(route: Route) {
  history.replaceState(history.state, "", routeHash(route));
  changed();
}

/** `parent`: where back leads when the page was opened from outside, such as by a notification */
export function goBack(parent: Route) {
  if ((history.state as { inside?: boolean } | null)?.inside) history.back();
  else replace(parent);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  window.addEventListener("hashchange", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
    window.removeEventListener("hashchange", listener);
  };
};

const hash = () => location.hash;
export const useRoute = (): Route => parseRoute(useSyncExternalStore(subscribe, hash));

const wide = matchMedia("(min-width: 800px)");
const onWide = (listener: () => void) => {
  wide.addEventListener("change", listener);
  return () => wide.removeEventListener("change", listener);
};
/** Room for the list beside the open session: a tablet, or a large phone on its side */
export const useWide = () => useSyncExternalStore(onWide, () => wide.matches);
