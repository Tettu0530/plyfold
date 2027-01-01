import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveTheme, THEMES, themesOf } from "./theme";
import type { PluginInfo } from "./types";

const css = readFileSync(join(import.meta.dirname, "../themes.css"), "utf8");
const tokens = readFileSync(join(import.meta.dirname, "../ui-tokens.css"), "utf8");

/** The values a theme sets, by token */
function values(id: string): Record<string, string> {
  const block = (text: string) => new RegExp(`\\[data-theme="${id}"\\] \\{([^}]*)\\}`).exec(text)?.[1] ?? "";
  return Object.fromEntries([...(block(tokens) + block(css)).matchAll(/--([\w-]+): ([^;]+);/g)].map((m) => [m[1], m[2]]));
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe("themes", () => {
  it("follows the system, and falls back to the default for a theme it does not know", () => {
    expect(resolveTheme("system", true).id).toBe("light");
    expect(resolveTheme("system", false).id).toBe("dark");
    expect(resolveTheme("paper", false)).toEqual({ id: "paper", scheme: "light" });
    expect(resolveTheme("removed", true).id).toBe("dark");
    expect(resolveTheme(undefined, true).id).toBe("dark");
  });

  it("offers the themes of the user's loaded plugins, and keeps the last one until they are read", () => {
    const theme = { id: "dusk", name: "Dusk", scheme: "light" as const, colors: { "--background": "#ffffff" } };
    const plugin = (id: string, scope: "user" | "repo", kind: string) => ({ id, name: id, scope, state: { kind }, themes: [theme] }) as unknown as PluginInfo;
    const themes = themesOf([plugin("mine", "user", "loaded"), plugin("repo", "repo", "loaded"), plugin("broken", "user", "invalid")]);
    expect(themes.map((t) => t.id)).toEqual(["plugin:mine/dusk"]);
    expect(resolveTheme("plugin:mine/dusk", false, themes)).toBe(themes[0]);
    expect(resolveTheme("plugin:mine/dusk", false, null, themes[0])).toBe(themes[0]);
    expect(resolveTheme("plugin:mine/dusk", false, null, null).id).toBe("dark");
    expect(resolveTheme("plugin:mine/dusk", false, [], themes[0]).id).toBe("dark");
  });

  it("sets the same tokens in every theme", () => {
    const names = Object.keys(values("dark")).sort();
    expect(names.length).toBeGreaterThan(20);
    for (const { id } of THEMES) expect(Object.keys(values(id)).sort(), id).toEqual(names);
  });

  it("keeps text readable on every surface", () => {
    for (const { id } of THEMES) {
      const v = values(id);
      const text = [
        "foreground",
        "muted-foreground",
        "command",
        "mention-agent",
        "mention-computer",
        "mention-skill",
        "state-working",
        "state-permission",
        "state-stalled",
        "state-error",
      ];
      for (const name of text)
        for (const surface of ["background", "card", "popover", "muted"])
          expect(contrast(v[name], v[surface]), `${id}: ${name} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      for (const name of Object.keys(v).filter((n) => n.startsWith("syntax-token-")))
        for (const surface of ["background", "card"]) expect(contrast(v[name], v[surface]), `${id}: ${name} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(v["plyfold-primary"], v["plyfold-primary-foreground"]), id).toBeGreaterThanOrEqual(4.5);
    }
  });
});
