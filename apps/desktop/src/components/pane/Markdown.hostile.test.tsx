import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Markdown as PhoneMarkdown } from "@/remote/Markdown";
import { Markdown } from "./Markdown";

const TEXT = [
  "<script>alert(1)</script> <img src=x onerror=alert(1)> <iframe src=https://evil.example></iframe>",
  "[a](javascript:alert(1)) [b](JaVaScRiPt:alert(1)) [c](data:text/html,<script>1</script>) [d](vbscript:x) [e](plyfold://x) [f](&#106;avascript:alert(1))",
  "![seen](https://evil.example/pixel.png) ![svg](data:image/svg+xml,<svg/onload=alert(1)>)",
  "[ref]: javascript:alert(1)\n[x][ref] <javascript:alert(1)>",
  "$\\href{javascript:alert(1)}{x} \\includegraphics{https://evil.example/a.png} \\htmlData{a=b}{x}$",
  '```"><img src=x onerror=alert(1)>\n</code></pre><script>alert(1)</script>\n```',
].join("\n\n");

describe("Markdown from an agent that read something hostile", () => {
  for (const [where, component] of [
    ["window", Markdown],
    ["phone", PhoneMarkdown],
  ] as const) {
    it(`brings no markup, script or request of its own into the ${where}`, () => {
      const html = renderToStaticMarkup(createElement(component, { text: TEXT }));
      const tags = [...html.matchAll(/<([a-z]+)([^>]*)>/gi)].map(([, name, rest]) => ({ name, rest }));
      expect(tags.filter((t) => /^(script|iframe|object|embed|form|style|link|meta)$/i.test(t.name))).toEqual([]);
      expect(tags.filter((t) => /\son\w+=/i.test(t.rest.replace(/"[^"]*"/g, '""')))).toEqual([]);
      const attributes = (name: string) => tags.flatMap((t) => [...t.rest.matchAll(new RegExp(`\\s${name}="([^"]*)"`, "g"))].map((m) => m[1]));
      expect(attributes("href").filter((h) => h && !/^https?:/.test(h))).toEqual([]);
      expect(attributes("src").filter((s) => !s.startsWith("data:image/"))).toEqual([]);
    });
  }
});
