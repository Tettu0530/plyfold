import { describe, expect, it } from "vitest";

import { findInLines, firstMatchFrom, segmentLine } from "./fileFind";

describe("findInLines", () => {
  it("finds every occurrence in any case, in file order", () => {
    const lines = ["const Foo = foo();", "", "return FOO;"];
    expect(findInLines(lines, "foo")).toEqual([
      { line: 0, start: 6, end: 9 },
      { line: 0, start: 12, end: 15 },
      { line: 2, start: 7, end: 10 },
    ]);
    expect(findInLines(lines, "")).toEqual([]);
    expect(findInLines(lines, "missing")).toEqual([]);
  });

  it("does not overlap matches", () => {
    expect(findInLines(["aaaa"], "aa").map((m) => m.start)).toEqual([0, 2]);
  });

  it("matches as written where lower case changes a line's length", () => {
    // "İ" lowers to two code units, so the offsets would drift
    expect(findInLines(["İx x"], "x")).toEqual([
      { line: 0, start: 1, end: 2 },
      { line: 0, start: 3, end: 4 },
    ]);
  });
});

describe("firstMatchFrom", () => {
  const matches = [
    { line: 2, start: 0, end: 1 },
    { line: 5, start: 0, end: 1 },
    { line: 5, start: 3, end: 4 },
  ];
  it("starts at the first match on or below a line, wrapping to the top", () => {
    expect(firstMatchFrom(matches, 0)).toBe(0);
    expect(firstMatchFrom(matches, 3)).toBe(1);
    expect(firstMatchFrom(matches, 6)).toBe(0);
    expect(firstMatchFrom([], 3)).toBe(0);
  });
});

describe("segmentLine", () => {
  const tokens = [{ content: "const", color: "var(--k)" }, { content: " x = " }, { content: "'abc'", color: "var(--s)" }];

  it("keeps the tokens when nothing is marked", () => {
    expect(segmentLine("const x = 'abc'", tokens, [])).toEqual(tokens);
    expect(segmentLine("plain", undefined, [])).toEqual([{ content: "plain" }]);
  });

  it("cuts tokens where marks start and end", () => {
    const marks = [
      { start: 3, end: 7, current: false },
      { start: 11, end: 13, current: true },
    ];
    expect(segmentLine("const x = 'abc'", tokens, marks)).toEqual([
      { content: "con", color: "var(--k)" },
      { content: "st", color: "var(--k)", mark: "hit" },
      { content: " x", mark: "hit" },
      { content: " = " },
      { content: "'", color: "var(--s)" },
      { content: "ab", color: "var(--s)", mark: "current" },
      { content: "c'", color: "var(--s)" },
    ]);
  });

  it("marks a plain line", () => {
    expect(segmentLine("abcdef", undefined, [{ start: 2, end: 4, current: false }])).toEqual([
      { content: "ab" },
      { content: "cd", mark: "hit" },
      { content: "ef" },
    ]);
  });
});
