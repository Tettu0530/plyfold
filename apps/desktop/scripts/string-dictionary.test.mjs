import { describe, expect, it } from "vitest";

import { readStringDictionary } from "./string-dictionary.mjs";

const read = (object) => readStringDictionary(`const a=1,Z1=${object},b=2;`, "Z1");

describe("readStringDictionary", () => {
  it("reads the strings of a minified object", () => {
    expect(read(`{cancel:"Cancel",$a_1:'it\\'s',"b-c":"{n} \\"left\\"",\n d : "\\u3042\\x41\\u{1F600}\\n…" ,}`)).toEqual({
      cancel: "Cancel",
      $a_1: "it's",
      "b-c": '{n} "left"',
      d: "あA😀\n…",
    });
    expect(read("{}")).toEqual({});
    expect(Object.keys(read(`{"__proto__":"x"}`))).toEqual(["__proto__"]);
  });

  it("refuses everything that is not a string written out in full, and runs none of it", () => {
    globalThis.ran = false;
    for (const value of [
      "(globalThis.ran=true)",
      "globalThis.ran=true",
      '"a"+(globalThis.ran=true)',
      '"a",...(globalThis.ran=true)',
      '"a",[globalThis.ran=true]:"b"',
      '"a",get b(){return globalThis.ran=true}',
      "`${globalThis.ran=true}`",
      "`a`",
      "1",
      "null",
      '{b:"c"}',
      '["a"]',
      '"a"/**/',
      '"\\q"',
      '"\\01"',
      '"\\u{110000}"',
      '"a\nb"',
      '"a',
    ]) {
      expect(() => read(`{key:${value}}`), value).toThrow(/Z1 dictionary/);
    }
    expect(globalThis.ran).toBe(false);
    expect(() => readStringDictionary("var a={}", "Z1")).toThrow(/Could not locate/);
  });
});
