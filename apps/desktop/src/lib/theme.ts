// The app's color theme. The built-in colors are in themes.css, and a plugin's come with the plugin; this picks a theme
// and puts it on <html>.
import type { CSSProperties } from "react";
import { useSyncExternalStore } from "react";

import type { PluginInfo } from "./types";

export type Scheme = "dark" | "light";
export const THEMES = [
  { id: "dark", scheme: "dark" },
  { id: "black", scheme: "dark" },
  { id: "midnight", scheme: "dark" },
  { id: "espresso", scheme: "dark" },
  { id: "neon", scheme: "dark" },
  { id: "retro", scheme: "dark" },
  { id: "lagoon", scheme: "dark" },
  { id: "light", scheme: "light" },
  { id: "paper", scheme: "light" },
  { id: "bubblegum", scheme: "light" },
  { id: "citrus", scheme: "light" },
] as const satisfies readonly { id: string; scheme: Scheme }[];
export type BuiltInTheme = (typeof THEMES)[number]["id"];
export type PluginThemeId = `plugin:${string}/${string}`;
export type ThemeId = BuiltInTheme | PluginThemeId;
/** "system": Light or Dark, as the OS is set */
export type ThemeSetting = "system" | ThemeId;
/** `colors`: the custom properties a plugin's theme sets, all of them */
export type Theme = { id: ThemeId; scheme: Scheme; colors?: Record<string, string> };
export type PluginTheme = Theme & { id: PluginThemeId; name: string; plugin: string; colors: Record<string, string> };

export const isPluginTheme = (id: string): id is PluginThemeId => id.startsWith("plugin:");
/** Custom properties for an element that shows a plugin theme's colors */
export const themeStyle = (colors: Record<string, string> | undefined) => colors as CSSProperties | undefined;

/** The themes of the user's own plugins; a repository's plugin cannot change how the whole app looks */
export function themesOf(plugins: PluginInfo[]): PluginTheme[] {
  return plugins
    .filter((p) => p.scope === "user" && p.state.kind === "loaded")
    .flatMap((p) => (p.themes ?? []).map((t) => ({ id: `plugin:${p.id}/${t.id}` as const, name: t.name, plugin: p.name, scheme: t.scheme, colors: t.colors })));
}

/** Read by public/theme.js before the first paint */
const STORAGE_KEY = "plyfold.theme";

/** The theme on screen when the window was last open: a plugin's is used from here until the plugins are read */
function remembered(): Theme | null {
  try {
    const last = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Theme | null;
    return last && isPluginTheme(last.id) && last.colors ? last : null;
  } catch {
    return null;
  }
}

/** `plugins`: null until they are read */
export function resolveTheme(setting: string | undefined, systemLight: boolean, plugins: readonly Theme[] | null = [], last: Theme | null = null): Theme {
  if (setting === "system") return systemLight ? { id: "light", scheme: "light" } : { id: "dark", scheme: "dark" };
  const found = THEMES.find((t) => t.id === setting) ?? plugins?.find((t) => t.id === setting);
  return found ?? (!plugins && last?.id === setting ? last : null) ?? THEMES[0];
}

let setting: string | undefined;
let current: Theme = THEMES[0];
let plugins: readonly PluginTheme[] | null = null;
const NONE: readonly PluginTheme[] = [];
const listeners = new Set<() => void>();
const system = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)") : null;

function update() {
  // Tests of the store run without a page
  const root = typeof document === "undefined" ? null : document.documentElement;
  if (!root) return;
  const next = resolveTheme(setting, system?.matches ?? false, plugins, remembered());
  root.dataset.theme = next.id;
  root.classList.toggle("dark", next.scheme === "dark");
  root.classList.toggle("light", next.scheme === "light");
  // Properties of the theme before, also those theme.js set
  for (const name of [...root.style].filter((n) => n.startsWith("--") && !(next.colors && n in next.colors))) root.style.removeProperty(name);
  for (const [name, value] of Object.entries(next.colors ?? {})) root.style.setProperty(name, value);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ id: next.id, scheme: next.scheme, colors: next.colors }));
  } catch {
    // Only the first paint of the next launch needs it
  }
  if (next.id === current.id && JSON.stringify(next.colors) === JSON.stringify(current.colors)) return;
  current = next;
  notify();
}

function notify() {
  for (const listener of listeners) listener();
}

system?.addEventListener("change", () => {
  if (setting === "system") update();
});

export function applyTheme(next: string | undefined) {
  setting = next;
  update();
}

/** The plugins were read, at the start or again */
export function setPluginThemes(next: PluginTheme[]) {
  plugins = next;
  if (setting !== undefined) update();
  notify();
}

const snapshot = () => current;
const pluginSnapshot = () => plugins ?? NONE;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The theme on screen ("system" already resolved) */
export const useTheme = (): Theme => useSyncExternalStore(subscribe, snapshot, snapshot);
export const usePluginThemes = (): readonly PluginTheme[] => useSyncExternalStore(subscribe, pluginSnapshot, pluginSnapshot);
