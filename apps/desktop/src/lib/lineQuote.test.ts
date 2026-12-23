import { describe, expect, it } from "vitest";

import { formatFinding } from "./diffAnnotations";
import { excerptOf, lineRange, quoteBlock } from "./lineQuote";

describe("line quotes", () => {
  const lines = ["one", "two", "three", "four"];

  it("names a line or a range", () => {
    expect(lineRange(3, 3)).toBe("3");
    expect(lineRange(3, 9)).toBe("3–9");
  });

  it("takes inclusive 1-based lines", () => {
    expect(excerptOf(lines, 2, 3)).toBe("two\nthree");
    expect(excerptOf(lines, 4, 4)).toBe("four");
    expect(excerptOf(lines, 3, 10)).toBe("three\nfour");
  });

  it("fences an excerpt so its own backticks cannot close the block", () => {
    expect(quoteBlock("a.ts 1–2", "x\ny", "typescript")).toBe("a.ts 1–2\n```typescript\nx\ny\n```");
    expect(quoteBlock("README.md 4", "```sh\nls\n```", null)).toBe("README.md 4\n````\n```sh\nls\n```\n````");
  });

  it("writes a finding the way diff comments do", () => {
    expect(formatFinding("a.ts lines 2–3", "two\nthree", "Explain this.")).toBe("a.ts lines 2–3\n\n    two\n    three\n\nExplain this.");
  });
});
