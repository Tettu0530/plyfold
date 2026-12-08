import { describe, expect, it } from "vitest";

import { en } from "./en";
import { es } from "./es";
import { fr } from "./fr";
import { format, resolveLang, t } from "./index";
import { ja } from "./ja";
import { pt } from "./pt";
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

  it("looks up by language and resolves supported languages", () => {
    expect(t("sidebar.newSession", undefined, "en")).toBe("New session");
    expect(t("sidebar.newSession", undefined, "ja")).toBe("新しいセッション");
    expect(t("sidebar.newSession", undefined, "es")).not.toBe("New session");
    expect(t("sidebar.newSession", undefined, "pt")).not.toBe("New session");
    expect(t("sidebar.newSession", undefined, "fr")).not.toBe("New session");
    expect(resolveLang("es")).toBe("es");
    expect(resolveLang("pt")).toBe("pt");
    expect(resolveLang("fr")).toBe("fr");
  });

  it("has an entry in every language for every Japanese key, and nothing extra", () => {
    for (const other of [en, zh, es, pt, fr] as Record<string, Record<string, string>>[]) {
      for (const [ns, dict] of Object.entries(ja)) {
        const e = other[ns];
        expect(Object.keys(e ?? {}).sort(), ns).toEqual(Object.keys(dict).sort());
        for (const [k, v] of Object.entries(e ?? {})) expect(v.trim(), `${ns}.${k}`).not.toBe("");
      }
    }
  });
});
