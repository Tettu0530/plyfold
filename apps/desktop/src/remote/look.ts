// This phone's own theme: the computer's stays as it is
import { applyTheme, type ThemeSetting } from "@/lib/theme";

const KEY = "plyfold.remote.theme";

export const savedTheme = () => (localStorage.getItem(KEY) ?? "dark") as ThemeSetting;

function paint() {
  const color = getComputedStyle(document.documentElement).getPropertyValue("--background").trim();
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
}

export function changeTheme(theme: ThemeSetting) {
  localStorage.setItem(KEY, theme);
  applyTheme(theme);
  paint();
}

export function startTheme() {
  applyTheme(savedTheme());
  paint();
  // After lib/theme.ts, which follows the phone when the theme is "system"
  matchMedia("(prefers-color-scheme: light)").addEventListener("change", paint);
}
