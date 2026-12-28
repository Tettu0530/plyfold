import { describe, expect, it } from "vitest";

import { findQuoted, quotable, quoteBlock, splitQuote } from "./quote";

describe("quote", () => {
  it("round-trips a multi-line quote and the question after it", () => {
    const sent = quoteBlock("first line\n\nsecond line") + "why?";
    expect(splitQuote(sent)).toEqual({ quote: "first line\n\nsecond line", rest: "why?" });
  });

  it("returns null for text without a leading quote", () => {
    expect(splitQuote("why?\n> not a leading quote")).toBeNull();
  });

  it("cuts a long quote", () => {
    expect(quoteBlock("x".repeat(3000)).length).toBeLessThan(1600);
  });

  it("quotes a reply without what it quotes itself", () => {
    expect(quotable(quoteBlock("an answer") + "why?")).toBe("why?");
    expect(quotable("plain")).toBe("plain");
  });

  it("finds the message a quote came from, without its Markdown, the latest one before the reply", () => {
    const items = [
      { kind: "agent", text: "Use **the first** plan:\n\n- `beta`" },
      { kind: "user", text: "ok" },
      { kind: "agent", text: "Use the first plan again" },
      { kind: "tool", text: "Use the first plan" },
      { kind: "user", text: quoteBlock("Use the first plan") + "yes" },
      { kind: "agent", text: "Use the first plan, done" },
    ];
    expect(findQuoted(items, "Use the first plan", 4)).toBe(2);
    expect(findQuoted(items, "the first plan:\nbeta", 4)).toBe(0);
    // Quoted by a reply is not said by it
    expect(findQuoted(items, "Use the first plan", 5)).toBe(2);
    expect(findQuoted(items, quoteBlock("x".repeat(3000)), 5)).toBeNull();
    expect(findQuoted(items, "…", 5)).toBeNull();
  });
});
