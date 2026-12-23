import { describe, expect, it } from "vitest";

import { detectDelimiter, parseDelimited } from "./csv";

describe("detectDelimiter", () => {
  it("uses a tab for .tsv files", () => {
    expect(detectDelimiter("a,b\n1,2\n", "/r/x.tsv")).toBe("\t");
  });

  it("picks the delimiter that splits the lines evenly", () => {
    expect(detectDelimiter("a,b,c\n1,2,3\n4,5,6\n")).toBe(",");
    expect(detectDelimiter("a;b;c\n1,5;2;3\n4;5;6\n")).toBe(";");
    expect(detectDelimiter("name\tnote\nx\tuses, commas\ny\tand, more, commas\n")).toBe("\t");
    expect(detectDelimiter('a|b\n"x|y"|2\n')).toBe("|");
  });

  it("falls back to a comma", () => {
    expect(detectDelimiter("one column\nvalue\n")).toBe(",");
    expect(detectDelimiter("")).toBe(",");
  });
});

describe("parseDelimited", () => {
  it("splits rows and fields with RFC 4180 quoting", () => {
    expect(parseDelimited('a,b\n"x, y","say ""hi"""\r\n"multi\nline",3\n', ",")).toEqual([
      ["a", "b"],
      ["x, y", 'say "hi"'],
      ["multi\nline", "3"],
    ]);
  });

  it("keeps a last row without a line break and empty fields", () => {
    expect(parseDelimited("a\t\tc\n1\t2", "\t")).toEqual([
      ["a", "", "c"],
      ["1", "2"],
    ]);
  });

  it("drops a row cut short when only the start of the file was read", () => {
    expect(parseDelimited("a,b\n1,2\n3,", ",", true)).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(parseDelimited("a,b\n1,2\n", ",", true)).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });
});
