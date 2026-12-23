import { describe, expect, it } from "vitest";

import { lineRange } from "./SourceEditor";

describe("lineRange", () => {
  const text = "one\ntwo\nthree\n";
  it("finds a line and a run of lines", () => {
    expect(text.slice(lineRange(text, 2).start, lineRange(text, 2).end)).toBe("two");
    const r = lineRange(text, 1, 3);
    expect(text.slice(r.start, r.end)).toBe("one\ntwo\nthree");
  });

  it("stops at the end of the text", () => {
    expect(lineRange(text, 9)).toEqual({ start: text.length, end: text.length });
    expect(lineRange("a\nb", 2, 5)).toEqual({ start: 2, end: 3 });
  });
});
