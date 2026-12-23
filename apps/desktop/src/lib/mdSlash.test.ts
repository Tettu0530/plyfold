import { describe, expect, it } from "vitest";

import { imageSrcFor, matchSlash, SLASH_IDS, slashAllowed, slashKey, type SlashId } from "./mdSlash";

const JA: Record<SlashId, string> = {
  h1: "見出し 1",
  h2: "見出し 2",
  h3: "見出し 3",
  bullet: "箇条書き",
  ordered: "番号付き",
  todo: "ToDo",
  code: "コード",
  table: "表",
  quote: "引用",
  callout: "注記",
  rule: "区切り線",
  image: "画像",
};
const label = (id: SlashId) => JA[id];

describe("matchSlash", () => {
  it("offers everything in order before anything is typed", () => {
    expect(matchSlash("", label)).toEqual([...SLASH_IDS]);
  });

  it("filters by label, English name, syntax and kana", () => {
    expect(matchSlash("見出し", label)).toEqual(["h1", "h2", "h3"]);
    expect(matchSlash("みだし", label)).toEqual(["h1", "h2", "h3"]);
    expect(matchSlash("h2", label)).toEqual(["h2"]);
    expect(matchSlash("TABLE", label)).toEqual(["table"]);
    expect(matchSlash("表", label)).toEqual(["table"]);
    expect(matchSlash("todo", label)).toEqual(["todo"]);
    expect(matchSlash("warning", label)).toEqual(["callout"]);
    expect(matchSlash("がぞう", label)).toEqual(["image"]);
  });

  it("puts prefix matches before matches inside a word", () => {
    // "list" (bullet, ordered) and "line" (rule) start with it
    expect(matchSlash("li", label)).toEqual(["bullet", "ordered", "rule"]);
    // "task" and "table" start with it, "important" (callout) only contains it
    expect(matchSlash("ta", label)).toEqual(["todo", "table", "callout"]);
    // "ode" is inside "code" and "codeblock" only
    expect(matchSlash("ode", label)).toEqual(["code"]);
  });

  it("finds nothing for unrelated text", () => {
    expect(matchSlash("zzz", label)).toEqual([]);
  });
});

const key = (k: string, mods: Partial<Record<"shiftKey" | "metaKey" | "ctrlKey" | "altKey", boolean>> = {}) => ({
  key: k,
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  ...mods,
});

describe("slashKey", () => {
  it("moves, picks and closes", () => {
    expect(slashKey(key("ArrowDown"), false)).toBe("down");
    expect(slashKey(key("ArrowUp"), false)).toBe("up");
    expect(slashKey(key("Enter"), false)).toBe("pick");
    expect(slashKey(key("Escape"), false)).toBe("close");
    expect(slashKey(key("a"), false)).toBeNull();
  });

  it("leaves modified keys to the editor", () => {
    expect(slashKey(key("Enter", { shiftKey: true }), false)).toBeNull();
    expect(slashKey(key("Enter", { metaKey: true }), false)).toBeNull();
    expect(slashKey(key("ArrowDown", { metaKey: true, shiftKey: true }), false)).toBeNull();
  });

  it("does nothing with keys of an IME composition, so Enter confirms the conversion", () => {
    for (const k of ["Enter", "ArrowDown", "ArrowUp", "Escape"]) expect(slashKey(key(k), true)).toBeNull();
  });
});

describe("slashAllowed", () => {
  it("does not open while composing, but an open menu stays open", () => {
    expect(slashAllowed(false, false)).toBe(true);
    expect(slashAllowed(false, true)).toBe(false);
    expect(slashAllowed(true, true)).toBe(true);
  });
});

describe("imageSrcFor", () => {
  it("keeps URLs and escapes their spaces", () => {
    expect(imageSrcFor(" https://example.com/a b.png ", "/w/docs")).toBe("https://example.com/a%20b.png");
    expect(imageSrcFor("data:image/png;base64,AAA", null)).toBe("data:image/png;base64,AAA");
  });

  it("makes paths inside the file's folder relative, and escapes what would end the link", () => {
    expect(imageSrcFor("/w/docs/img/shot 1 (2).png", "/w/docs")).toBe("img/shot%201%20%282%29.png");
    expect(imageSrcFor("/elsewhere/a.png", "/w/docs")).toBe("/elsewhere/a.png");
    expect(imageSrcFor("C:\\w\\docs\\a.png", "C:\\w\\docs")).toBe("a.png");
    expect(imageSrcFor('"img/a.png"', null)).toBe("img/a.png");
    expect(imageSrcFor("<img/a b.png>", null)).toBe("img/a%20b.png");
    expect(imageSrcFor("100%.png", null)).toBe("100%25.png");
  });

  it("gives nothing for an empty answer", () => {
    expect(imageSrcFor("   ", null)).toBeNull();
  });
});
