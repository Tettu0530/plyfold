import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { expect, it } from "vitest";

import { remarkLinkEnd } from "./linkEnd";

const html = (text: string) =>
  renderToStaticMarkup(<ReactMarkdown remarkPlugins={[remarkGfm, remarkLinkEnd]}>{text}</ReactMarkdown>)
    .replace(/^<p>|<\/p>$/g, "")
    .replace(/<a href="([^"]*)">([^<]*)<\/a>/g, (_, href, text) => (href === encodeURI(text) ? `[${text}]` : `[${text}|${href}]`));

it("ends a bare URL at full-width punctuation, and keeps the bold around it", () => {
  const url = "https://github.com/me/e-portal";
  expect(html(`版は **${url}**（手元は \`/Users/me\`）`)).toBe(`版は <strong>[${url}]</strong>（手元は <code>/Users/me</code>）`);
  expect(html(`**${url}**です`)).toBe(`<strong>[${url}]</strong>です`);
  expect(html(`（${url}）と「${url}」、${url}。`)).toBe(`（[${url}]）と「[${url}]」、[${url}]。`);
  expect(html("https://example.com、次")).toBe("[https://example.com]、次");
  expect(html("www.example.com/a（b）")).toBe("[www.example.com/a|http://www.example.com/a]（b）");
});

it("leaves other URLs as GFM has them", () => {
  for (const url of ["https://ja.wikipedia.org/wiki/日本語", "https://example.com/a*b/c?d=e&f=g#h", "https://example.com/a_(b)", "https://example.com/**/x"]) {
    const shown = url.replace("&", "&amp;");
    expect(html(`see ${url} now`)).toBe(`see [${shown}] now`);
  }
  expect(html("**https://example.com/a** and https://example.com/b.")).toBe("<strong>[https://example.com/a]</strong> and [https://example.com/b].");
  expect(html("[名前](https://example.com/a（b）)")).toBe("[名前|https://example.com/a%EF%BC%88b%EF%BC%89]");
});
