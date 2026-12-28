// The computers this phone is paired with. It keeps one page, from the computer it paired with first, and talks to each
// directly: none passes on what another one says. What lets it in is a cookie of each computer's own, which no script
// here can read; only their addresses are kept
import { createContext, useContext, useMemo, useSyncExternalStore } from "react";

import { forgetLast } from "./feed";
import { go, type Route } from "./nav";
import { sender } from "./send";

/** `id`: its address without https://, or empty for the one this page is from. `name`: what it last said it is called */
export interface Computer {
  id: string;
  name: string;
}

const KEY = "plyfold.remote.computers";
const SHOWN = "plyfold.remote.computer";
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/;

/** An address as typed or pasted. Null: not one, or this page's own */
export function hostOf(typed: string, own = location.host): string | null {
  const host = typed
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/.*$/, "");
  return HOST.test(host) && host !== own ? host : null;
}

export function parseComputers(saved: string | null): Computer[] {
  const own = { id: "", name: "" };
  try {
    const all = JSON.parse(saved ?? "[]") as Computer[];
    const others = all.filter((c) => typeof c.name === "string" && (c.id === "" || HOST.test(c.id)));
    return others.some((c) => c.id === "") ? others : [own, ...others];
  } catch {
    return [own];
  }
}

let computers = parseComputers(localStorage.getItem(KEY));
let shown = localStorage.getItem(SHOWN) ?? "";
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

function keep(next: Computer[]) {
  computers = next;
  localStorage.setItem(KEY, JSON.stringify(next));
  listeners.forEach((listener) => listener());
}

export const useComputers = () => useSyncExternalStore(subscribe, () => computers);

/** The computer whose sessions are listed */
export const useShown = () => {
  const id = useSyncExternalStore(subscribe, () => shown);
  return useComputers().some((c) => c.id === id) ? id : "";
};

export function show(id: string) {
  shown = id;
  localStorage.setItem(SHOWN, id);
  listeners.forEach((listener) => listener());
}

export function addComputer(id: string) {
  if (!computers.some((c) => c.id === id)) keep([...computers, { id, name: "" }]);
  show(id);
}

export function removeComputer(id: string) {
  forgetLast(id);
  keep(computers.filter((c) => c.id !== id));
}

export function nameComputer(id: string, name: string) {
  if (computers.some((c) => c.id === id && c.name !== name)) keep(computers.map((c) => (c.id === id ? { id, name } : c)));
}

/** Before it has said its name: the first part of its address */
export const computerName = (c: Computer) => c.name || (c.id || location.host).split(/[.:]/)[0];

/** The computer the parts below are about */
const Current = createContext("");
export const OnComputer = Current.Provider;
export const useComputer = () => useContext(Current);

export function useSend() {
  const computer = useComputer();
  return useMemo(() => sender(computer), [computer]);
}

type Place = { page: "new" | "usage" | "trash" } | { page: "session" | "changes"; session: string };

/** Open a page about the same computer */
export function useGo() {
  const computer = useComputer();
  return useMemo(() => (place: Place) => go({ ...place, computer } as Route), [computer]);
}
