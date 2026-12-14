import { describe, expect, it } from "vitest";

import { quoteBlock, splitQuote } from "./quote";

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
});
