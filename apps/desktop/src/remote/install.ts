// Android offers to add the page to its Home Screen through the page itself. An iPhone has it only in the share menu
import { useSyncExternalStore } from "react";

interface Offer extends Event {
  prompt: () => Promise<unknown>;
}

let offer: Offer | null = null;
const listeners = new Set<() => void>();
const change = (next: Offer | null) => {
  offer = next;
  listeners.forEach((listener) => listener());
};

/** It comes once, early */
export function watchInstall() {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    change(e as Offer);
  });
  window.addEventListener("appinstalled", () => change(null));
}

const ask = () => {
  // It can be used once
  void offer?.prompt();
  change(null);
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Null: nothing to offer */
export const useInstall = () => (useSyncExternalStore(subscribe, () => offer) ? ask : null);
