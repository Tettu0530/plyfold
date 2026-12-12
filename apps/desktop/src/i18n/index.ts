// UI string localization (Japanese, English, Simplified Chinese, Spanish, Portuguese, French, Korean, Russian; more languages only need a dictionary)
//
//   const t = useT();  t("sidebar.newSession")  t("diff.files", { count: 3 })
//
// - Dictionaries are one file per namespace (i18n/ja/*.ts is the source; other languages are type-checked to have the same keys)
// - Interpolation: "{name}". Plurals: "{count, plural, one {# file} other {# files}}" (Intl.PluralRules; # is the count)
// - The language comes from the language setting (auto follows the system language). Resolution and key conventions are in docs/i18n.md
import { create } from "zustand";

import { en } from "./en";
import type { ja } from "./ja";

export const LANGS = [
  { value: "ja", label: "日本語" },
  { value: "en", label: "English" },
  { value: "zh", label: "简体中文" },
  { value: "es", label: "Español" },
  { value: "pt", label: "Português" },
  { value: "fr", label: "Français" },
  { value: "ko", label: "한국어" },
  { value: "ru", label: "Русский" },
] as const;

export type Lang = (typeof LANGS)[number]["value"];
export type LangSetting = "auto" | Lang;

/** Value for <html lang> (WebKit uses it to pick CJK glyphs and fonts) */
const HTML_LANG: Record<Lang, string> = { ja: "ja", en: "en", zh: "zh-CN", es: "es", pt: "pt", fr: "fr", ko: "ko", ru: "ru" };

type Dict = typeof ja;
type RawDict = Record<string, Record<string, string>>;
/** All "namespace.key" names (the type catches key typos) */
export type MessageKey = { [N in keyof Dict]: `${N & string}.${keyof Dict[N] & string}` }[keyof Dict];
export type Params = Record<string, string | number>;

// Only English is bundled in the entry chunk as an immediate fallback; other locales load dynamically on demand.
const DICTS: Partial<Record<Lang, RawDict>> = { en };
const LOADERS: Record<Exclude<Lang, "en">, () => Promise<RawDict>> = {
  ja: () => import("./ja").then((m) => m.ja),
  zh: () => import("./zh").then((m) => m.zh),
  es: () => import("./es").then((m) => m.es),
  pt: () => import("./pt").then((m) => m.pt),
  fr: () => import("./fr").then((m) => m.fr),
  ko: () => import("./ko").then((m) => m.ko),
  ru: () => import("./ru").then((m) => m.ru),
};
const pendingLoads = new Map<Lang, Promise<void>>();

const isLang = (value: string): value is Lang => Object.hasOwn(HTML_LANG, value);

/** Pick from the system (WebView) language, falling back to English. Chinese means Simplified only (Traditional locales aren't supported yet, so move on to the next candidate) */
export function detectLang(langs: readonly string[] = typeof navigator === "undefined" ? [] : [...(navigator.languages ?? []), navigator.language]): Lang {
  for (const l of langs) {
    const tag = l?.toLowerCase() ?? "";
    const base = tag.split("-")[0];
    if (isLang(base) && (base !== "zh" || !/hant|-tw|-hk|-mo/.test(tag))) return base;
  }
  return "en";
}

export const resolveLang = (s: LangSetting | undefined | null): Lang => (s && isLang(s) ? s : detectLang());

const useLangStore = create<{ lang: Lang; rev: number }>(() => ({ lang: detectLang(), rev: 0 }));

/** Load a locale's dictionary chunk if it is not already in memory. */
export function ensureLang(lang: Lang): Promise<void> {
  if (DICTS[lang]) return Promise.resolve();
  const existing = pendingLoads.get(lang);
  if (existing) return existing;
  const load = LOADERS[lang as Exclude<Lang, "en">]()
    .then((dict) => {
      DICTS[lang] = dict;
      pendingLoads.delete(lang);
      useLangStore.setState((s) => (s.lang === lang ? { rev: s.rev + 1 } : s));
    })
    .catch((err) => {
      pendingLoads.delete(lang);
      throw err;
    });
  pendingLoads.set(lang, load);
  return load;
}

let langGen = 0;

/** Change the current language (when settings load or change), loading its locale chunk first so there is no fallback flash */
export async function setLang(lang: Lang): Promise<void> {
  const gen = ++langGen;
  if (!DICTS[lang]) {
    await ensureLang(lang);
    if (gen !== langGen) return;
  }
  useLangStore.setState((s) => ({ lang, rev: s.rev + 1 }));
  if (typeof document !== "undefined") document.documentElement.lang = HTML_LANG[lang];
}

/** Preload the initial locale before mounting React so the very first paint uses the right language. */
export async function initLang(setting?: LangSetting | null): Promise<Lang> {
  const lang = resolveLang(setting);
  await setLang(lang);
  return lang;
}

export const currentLang = () => useLangStore.getState().lang;

// ---- Formatting

const PLURAL_RULES: Record<Lang, Intl.PluralRules> = {
  ja: new Intl.PluralRules("ja"),
  en: new Intl.PluralRules("en"),
  zh: new Intl.PluralRules("zh"),
  es: new Intl.PluralRules("es"),
  pt: new Intl.PluralRules("pt"),
  fr: new Intl.PluralRules("fr"),
  ko: new Intl.PluralRules("ko"),
  ru: new Intl.PluralRules("ru"),
};

/** Pick the branch of {count, plural, one {...} other {...}} using the language's plural rules */
function plural(lang: Lang, n: number, body: string): string {
  const forms: Record<string, string> = {};
  const re = /(=\d+|zero|one|two|few|many|other)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g;
  for (let m = re.exec(body); m; m = re.exec(body)) forms[m[1]] = m[2];
  const pick = forms[`=${n}`] ?? forms[PLURAL_RULES[lang].select(n)] ?? forms.other ?? "";
  return pick.replace(/#/g, String(n));
}

export function format(lang: Lang, template: string, params?: Params): string {
  let s = template;
  if (params) {
    // Plurals first (they can contain {name})
    s = s.replace(/\{(\w+),\s*plural,\s*((?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\}/g, (_, k: string, body: string) => plural(lang, Number(params[k] ?? 0), body));
    s = s.replace(/\{(\w+)\}/g, (all, k: string) => (k in params ? String(params[k]) : all));
  }
  return s;
}

/** Look up in the current language. Missing or not-yet-loaded languages fall back to English (and then to the key itself) */
export function t(key: MessageKey, params?: Params, lang: Lang = currentLang()): string {
  const [ns, k] = key.split(".") as [string, string];
  const template = DICTS[lang]?.[ns]?.[k] ?? DICTS.en?.[ns]?.[k] ?? key;
  return format(lang, template, params);
}

export type T = (key: MessageKey, params?: Params) => string;

function makeBoundT(): Record<Lang, T> {
  return {
    ja: (key, params) => t(key, params, "ja"),
    en: (key, params) => t(key, params, "en"),
    zh: (key, params) => t(key, params, "zh"),
    es: (key, params) => t(key, params, "es"),
    pt: (key, params) => t(key, params, "pt"),
    fr: (key, params) => t(key, params, "fr"),
    ko: (key, params) => t(key, params, "ko"),
    ru: (key, params) => t(key, params, "ru"),
  };
}

let cachedRev = -1;
let cachedBound: Record<Lang, T> = makeBoundT();

/** For use in components. Re-renders when the language changes or finishes loading */
export function useT(): T {
  const lang = useLangStore((s) => s.lang);
  const rev = useLangStore((s) => s.rev);
  if (rev !== cachedRev) {
    cachedRev = rev;
    cachedBound = makeBoundT();
  }
  return cachedBound[lang];
}

export function useLang(): Lang {
  return useLangStore((s) => s.lang);
}

const KANA_RE = /[\u3040-\u30ff]/;
const HANGUL_RE = /[\uac00-\ud7af]/;

/**
 * Guess the language of conversation text (agent output or your own messages). Set as lang, separately from the UI language, to get the right glyphs
 * (so Japanese text isn't drawn with Chinese glyphs in the Chinese UI). Kana means Japanese, Hangul means Korean, otherwise undetermined
 */
export function contentLang(text: string): string | undefined {
  const sample = text.length > 512 ? text.slice(0, 512) : text;
  if (KANA_RE.test(sample)) return "ja";
  if (HANGUL_RE.test(sample)) return "ko";
  return undefined;
}
