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
});
