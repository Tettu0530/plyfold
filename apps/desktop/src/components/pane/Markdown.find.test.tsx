import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Markdown } from "./Markdown";

describe("Markdown tables", () => {
  it("renders cell line breaks and several forms of LaTeX while keeping the columns intact", () => {
    const text = [
      "| What | Value |",
      "| --- | --- |",
      "| Formula<br>next<BR />last | $$|x|$$<br/>\\[y^2\\]<br >$P(A | B)$ |",
      "| Probability | \\(z=0\\) |",
      "",
      "$$z=1$$",
    ].join("\n");
    const html = renderToStaticMarkup(createElement(Markdown, { text }));
    const table = html.slice(html.indexOf("<table"), html.indexOf("</table>"));
    expect(table).toContain("Formula<br/>next<br/>last");
    expect(table.match(/<td\b/g)).toHaveLength(4);
    expect(table.match(/class="katex"/g)).toHaveLength(4);
    expect(table).toContain('encoding="application/x-tex">|x|</annotation>');
    expect(table).toContain('encoding="application/x-tex">P(A | B)</annotation>');
    expect(table).not.toContain("katex-error");
    expect(html).toContain('class="katex-display"');
  });

  it("keeps code, escaped markup, and tags with attributes as text", () => {
    const text = ["| Examples |", "| --- |", "| `<br>` \\<br> &lt;br&gt; <br onmouseover=alert(1)> |", "", "Outside<br>table"].join("\n");
    const html = renderToStaticMarkup(createElement(Markdown, { text }));
    expect(html).toContain("&lt;br&gt;</code>");
    expect(html).toContain("&lt;br onmouseover=alert(1)&gt;");
    expect(html).toContain("Outside&lt;br&gt;table");
    expect(html).not.toContain("<br");
  });
});

describe("Markdown find marks", () => {
  it("marks each occurrence in an answer, and the active one", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: "one two one", needle: "one", activeOccurrence: 1 }));
    expect(html).toContain('data-find-hit="0"');
    expect(html).toContain('data-find-hit="1"');
    expect(html).toContain("bg-foreground/35");
  });

  it("marks a match inside inline code, in the same order as the text around it", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: "merge then `merge()`", needle: "merge", activeOccurrence: 1 }));
    expect(html).toContain('data-find-hit="0"');
    expect(html).toContain('data-find-hit="1"');
    expect(html).toContain("bg-foreground/35");
  });

  it("leaves a message alone when there is no query", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: "one two" }));
    expect(html).not.toContain("data-find-hit");
  });
});
