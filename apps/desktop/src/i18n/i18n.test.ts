import { describe, expect, it } from "vitest";

import { en } from "./en";
import { es } from "./es";
import { fr } from "./fr";
import { currentLang, detectLang, ensureLang, format, resolveLang, setLang, t } from "./index";
import { ja } from "./ja";
import { ko } from "./ko";
import { pt } from "./pt";
import { ru } from "./ru";
import { zh } from "./zh";

describe("i18n", () => {
  it("interpolates and picks plural forms by language", () => {
    const tpl = "{count, plural, one {# file} other {# files}} in {repo}";
    expect(format("en", tpl, { count: 1, repo: "plyfold" })).toBe("1 file in plyfold");
    expect(format("en", tpl, { count: 3, repo: "plyfold" })).toBe("3 files in plyfold");
    expect(format("ja", "{count, plural, other {# 件}}", { count: 1 })).toBe("1 件");
    expect(format("en", "{count, plural, =0 {none} other {#}}", { count: 0 })).toBe("none");
    expect(format("es", "{count, plural, one {# archivo} other {# archivos}}", { count: 1 })).toBe("1 archivo");
    expect(format("es", "{count, plural, one {# archivo} other {# archivos}}", { count: 2 })).toBe("2 archivos");
    expect(format("pt", "{count, plural, =0 {# arquivos} one {# arquivo} other {# arquivos}}", { count: 0 })).toBe("0 arquivos");
    expect(format("pt", "{count, plural, =0 {# arquivos} one {# arquivo} other {# arquivos}}", { count: 1 })).toBe("1 arquivo");
    expect(format("fr", "{count, plural, one {# fichier} other {# fichiers}}", { count: 1 })).toBe("1 fichier");
    expect(format("fr", "{count, plural, one {# fichier} other {# fichiers}}", { count: 3 })).toBe("3 fichiers");
  });

  it("loads locales dynamically, looks up by language, and resolves supported languages", async () => {
    await Promise.all((["ja", "en", "zh", "es", "pt", "fr", "ko", "ru"] as const).map(ensureLang));
    expect(t("sidebar.newSession", undefined, "en")).toBe("New session");
    expect(t("sidebar.newSession", undefined, "ja")).toBe("新しいセッション");
    expect(t("sidebar.newSession", undefined, "es")).not.toBe("New session");
    expect(t("sidebar.newSession", undefined, "pt")).not.toBe("New session");
    expect(t("sidebar.newSession", undefined, "fr")).not.toBe("New session");
    expect(resolveLang("es")).toBe("es");
    expect(resolveLang("pt")).toBe("pt");
    expect(resolveLang("fr")).toBe("fr");
    expect(resolveLang("ko")).toBe("ko");
    expect(resolveLang("ru")).toBe("ru");

    const prev = currentLang();
    await setLang("fr");
    expect(currentLang()).toBe("fr");
    expect(t("sidebar.newSession")).toBe(fr.sidebar.newSession);
    await setLang(prev);
  });

  it("selects the first supported system locale", () => {
    expect(detectLang(["zh-Hant-TW", "ko-KR", "en-US"])).toBe("ko");
    expect(detectLang(["de-DE", "ru-RU"])).toBe("ru");
    expect(detectLang(["zh-SG", "ru-RU"])).toBe("zh");
    expect(detectLang(["zh-HK", "de-DE"])).toBe("en");
  });

  it("formats counts in Korean and Russian", () => {
    expect(t("diff.changedFilesCount", { count: 2 }, "ko")).toBe("변경된 파일 2개");
    expect(t("diff.changedFilesCount", { count: 21 }, "ru")).toBe("Изменено 21 файл");
    expect(t("diff.changedFilesCount", { count: 24 }, "ru")).toBe("Изменено 24 файла");
    expect(t("diff.changedFilesCount", { count: 11 }, "ru")).toBe("Изменено 11 файлов");
  });

  it("has an entry in every language for every Japanese key, and nothing extra", () => {
    for (const other of [en, zh, es, pt, fr, ko, ru] as Record<string, Record<string, string>>[]) {
      for (const [ns, dict] of Object.entries(ja)) {
        const e = other[ns];
        expect(Object.keys(e ?? {}).sort(), ns).toEqual(Object.keys(dict).sort());
        for (const [k, v] of Object.entries(e ?? {})) expect(v.trim(), `${ns}.${k}`).not.toBe("");
      }
    }
  });

  it("keeps the same placeholders as Japanese", () => {
    // What format() substitutes: {name}, and the argument of {count, plural, ...} (# stands for that argument).
    // Category words (one, other, few, many, =0) are not arguments. Japanese does not pluralize, so a translation
    // may add {count, plural, ...} whose argument is not in the Japanese string. A name Japanese uses must still be
    // present, and a plain extra {name} must not.
    const namesIn = (value: string) => {
      const names = new Set<string>();
      for (const match of value.matchAll(/\{(\w+)\}/g)) if (match[1]) names.add(match[1]);
      for (const match of value.matchAll(/\{(\w+),\s*plural,/g)) if (match[1]) names.add(match[1]);
      return names;
    };
    const pluralArguments = (value: string) => {
      const names = new Set<string>();
      for (const match of value.matchAll(/\{(\w+),\s*plural,/g)) if (match[1]) names.add(match[1]);
      return names;
    };

    const problems: string[] = [];
    for (const [lang, other] of [
      ["en", en],
      ["zh", zh],
      ["es", es],
      ["pt", pt],
      ["fr", fr],
      ["ko", ko],
      ["ru", ru],
    ] as [string, Record<string, Record<string, string>>][]) {
      for (const [ns, dict] of Object.entries(ja)) {
        const translated = other[ns] ?? {};
        for (const [k, source] of Object.entries(dict)) {
          const jaNames = namesIn(source);
          const otherValue = translated[k] ?? "";
          const otherNames = namesIn(otherValue);
          const addedByPlural = pluralArguments(otherValue);
          const missing = [...jaNames].filter((name) => !otherNames.has(name)).sort();
          const extra = [...otherNames].filter((name) => !jaNames.has(name) && !addedByPlural.has(name)).sort();
          if (missing.length === 0 && extra.length === 0) continue;
          const detail = [...(missing.length ? [`missing ${missing.join(", ")}`] : []), ...(extra.length ? [`extra ${extra.join(", ")}`] : [])].join("; ");
          problems.push(`${lang} ${ns}.${k}: ${detail}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
