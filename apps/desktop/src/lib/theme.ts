// The app's color theme. The colors themselves are in themes.css; this picks one and puts it on <html>.
import { useSyncExternalStore } from "react";

export type Scheme = "dark" | "light";
export const THEMES = [
  { id: "dark", scheme: "dark" },
  { id: "black", scheme: "dark" },
  { id: "midnight", scheme: "dark" },
  { id: "espresso", scheme: "dark" },
  { id: "light", scheme: "light" },
  { id: "paper", scheme: "light" },
] as const satisfies readonly { id: string; scheme: Scheme }[];
export type ThemeId = (typeof THEMES)[number]["id"];
/** "system": Light or Dark, as the OS is set */
export type ThemeSetting = "system" | ThemeId;
export type Theme = { id: ThemeId; scheme: Scheme };

/** Read by public/theme.js before the first paint */
const STORAGE_KEY = "plyfold.theme";

export function resolveTheme(setting: string | undefined, systemLight: boolean): Theme {
  if (setting === "system") return systemLight ? { id: "light", scheme: "light" } : { id: "dark", scheme: "dark" };
  return THEMES.find((t) => t.id === setting) ?? THEMES[0];
}

let setting: string | undefined;
let current: Theme = THEMES[0];
const listeners = new Set<() => void>();
const system = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)") : null;

function update() {
  const next = resolveTheme(setting, system?.matches ?? false);
  // Tests of the store run without a page
  const root = typeof document === "undefined" ? null : document.documentElement;
  if (!root) return;
  root.dataset.theme = next.id;
  root.classList.toggle("dark", next.scheme === "dark");
  root.classList.toggle("light", next.scheme === "light");
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ id: next.id, scheme: next.scheme }));
  } catch {
    // Only the first paint of the next launch needs it
  }
  if (next.id === current.id) return;
  current = next;
  for (const listener of listeners) listener();
}

system?.addEventListener("change", () => {
  if (setting === "system") update();
});

export function applyTheme(next: string | undefined) {
  setting = next;
  update();
}

const snapshot = () => current;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The theme on screen ("system" already resolved) */
export const useTheme = (): Theme => useSyncExternalStore(subscribe, snapshot, snapshot);
