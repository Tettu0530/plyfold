import { describe, expect, it } from "vitest";

import { groupByFile, matchSegments } from "./contentSearch";
import { filesInside } from "./paths";

describe("groupByFile", () => {
  it("groups consecutive matches of one file", () => {
    const m = (path: string, line: number) => ({ path, line, text: "", ranges: [] as [number, number][] });
    const groups = groupByFile([m("a.ts", 1), m("a.ts", 9), m("b/c.ts", 2)]);
    expect(groups.map((g) => [g.path, g.matches.map((x) => x.line)])).toEqual([
      ["a.ts", [1, 9]],
      ["b/c.ts", [2]],
    ]);
  });
});

describe("matchSegments", () => {
  it("splits a line into plain and matched parts", () => {
    expect(
      matchSegments("let needle = needle;", [
        [4, 10],
        [13, 19],
      ]),
    ).toEqual([
      { text: "let ", hit: false },
      { text: "needle", hit: true },
      { text: " = ", hit: false },
      { text: "needle", hit: true },
      { text: ";", hit: false },
    ]);
  });

  it("clips overlapping ranges and drops those outside the text", () => {
    expect(
      matchSegments("abcdef", [
        [3, 5],
        [0, 2],
        [1, 4],
        [5, 99],
        [10, 12],
      ]),
    ).toEqual([
      { text: "ab", hit: true },
      { text: "cd", hit: true },
      { text: "e", hit: true },
      { text: "f", hit: true },
    ]);
    expect(matchSegments("plain", [])).toEqual([{ text: "plain", hit: false }]);
  });
});

describe("filesInside", () => {
  it("keeps only files inside the folder", () => {
    const hit = (path: string, directory = false) => ({ path, abs: `/r/${path}`, directory });
    expect(filesInside([hit("src/a.ts"), hit("src", true), hit("../x.ts"), hit("/etc/hosts"), hit("C:\\x.txt"), hit("b.md")]).map((h) => h.path)).toEqual([
      "src/a.ts",
      "b.md",
    ]);
  });
});
