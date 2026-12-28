// How the page looks and speaks on this phone. The computer's own settings stay as they are
import { initLang, type LangSetting } from "@/i18n";
import { applyTheme, type ThemeSetting } from "@/lib/theme";

const KEY = "plyfold.remote.theme";
const LANG = "plyfold.remote.language";

/** "auto": the phone's */
export const savedLang = () => (localStorage.getItem(LANG) ?? "auto") as LangSetting;

export async function changeLang(lang: LangSetting) {
  localStorage.setItem(LANG, lang);
  await initLang(lang);
}

/** The size the iPhone's own apps write in, against its usual 17 points. Set in the phone's settings */
function measure() {
  const ruler = document.createElement("span");
  ruler.style.cssText = "position:absolute;visibility:hidden;font:-apple-system-body";
  document.body.append(ruler);
  const size = parseFloat(getComputedStyle(ruler).fontSize);
  ruler.remove();
  document.documentElement.style.setProperty("--type", String(Math.min(1.4, Math.max(0.85, size / 17))));
}

export function startType() {
  // A Mac knows the font too, in a size of its own
  if (!CSS.supports("font", "-apple-system-body") || !navigator.maxTouchPoints) return;
  measure();
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && measure());
}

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
