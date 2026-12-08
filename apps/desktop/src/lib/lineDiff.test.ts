import { beforeAll, describe, expect, it } from "vitest";

import { setLang } from "@/i18n";

import { lineDiff } from "./lineDiff";

describe("lineDiff", () => {
  // The collapsed-lines text depends on the language; expected values are in Japanese
  beforeAll(() => setLang("ja"));
  it("marks changed lines and keeps nearby context", () => {
    const old = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n") + "\n";
    const neu = ["a", "b", "c", "d", "e", "F", "g", "h", "i", "j"].join("\n") + "\n";
    const d = lineDiff(old, neu, 2);
    expect(d.added).toBe(1);
    expect(d.removed).toBe(1);
    expect(d.lines.map((l) => `${l.kind}:${l.text}`)).toEqual(["note:… 3 行", "ctx:d", "ctx:e", "del:f", "add:F", "ctx:g", "ctx:h", "note:… 2 行"]);
    const del = d.lines.find((l) => l.kind === "del")!;
    expect(del.old).toBe(6);
  });

  it("treats a new file as all added", () => {
    const d = lineDiff(null, "x\ny\n");
    expect(d.lines.map((l) => l.kind)).toEqual(["add", "add"]);
    expect(d.lines[1].new).toBe(2);
  });

  it("finds insertions in the middle", () => {
    const d = lineDiff("1\n2\n3\n", "1\n2\nnew\n3\n", 0);
    expect(d.lines.map((l) => `${l.kind}:${l.text}`)).toEqual(["note:… 2 行", "add:new", "note:… 1 行"]);
  });

  it("handles identical and empty inputs without changes", () => {
    expect(lineDiff("", "")).toEqual({ lines: [], added: 0, removed: 0 });
    expect(lineDiff("a\nb\n", "a\nb\n")).toEqual({
      lines: [{ kind: "note", old: null, new: null, text: "… 2 行" }],
      added: 0,
      removed: 0,
    });
  });

  it("computes minimal diffs on large files with edits far apart (exceeding old O(NM) limit)", () => {
    const base = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`);
    const next = base.slice();
    next[10] = "line 11 edited";
    next[4990] = "line 4991 edited";
    const d = lineDiff(base.join("\n") + "\n", next.join("\n") + "\n", 1);
    expect(d.added).toBe(2);
    expect(d.removed).toBe(2);
    expect(d.lines.map((l) => `${l.kind}:${l.text}`)).toEqual([
      "note:… 9 行",
      "ctx:line 10",
      "del:line 11",
      "add:line 11 edited",
      "ctx:line 12",
      "note:… 4977 行",
      "ctx:line 4990",
      "del:line 4991",
      "add:line 4991 edited",
      "ctx:line 4992",
      "note:… 8 行",
    ]);
  });

  it("reconstructs both inputs across varied random sequences with large context", () => {
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    const alphabet = ["a", "b", "c", "d", "e"];
    for (let t = 0; t < 60; t++) {
      const lenA = Math.floor(rand() * 25);
      const lenB = Math.floor(rand() * 25);
      const a = Array.from({ length: lenA }, () => alphabet[Math.floor(rand() * alphabet.length)]);
      const b = Array.from({ length: lenB }, () => alphabet[Math.floor(rand() * alphabet.length)]);
      const d = lineDiff(a.join("\n"), b.join("\n"), 100);
      const rebuiltOld: string[] = [];
      const rebuiltNew: string[] = [];
      let oldLine = 1;
      let newLine = 1;
      let adds = 0;
      let dels = 0;
      for (const l of d.lines) {
        if (l.kind === "note") continue;
        if (l.kind === "ctx") {
          expect(l.old).toBe(oldLine++);
          expect(l.new).toBe(newLine++);
          rebuiltOld.push(l.text);
          rebuiltNew.push(l.text);
        } else if (l.kind === "del") {
          expect(l.old).toBe(oldLine++);
          expect(l.new).toBeNull();
          rebuiltOld.push(l.text);
          dels++;
        } else if (l.kind === "add") {
          expect(l.old).toBeNull();
          expect(l.new).toBe(newLine++);
          rebuiltNew.push(l.text);
          adds++;
        }
      }
      expect(d.added).toBe(adds);
      expect(d.removed).toBe(dels);
      if (d.added > 0 || d.removed > 0) {
        expect(rebuiltOld).toEqual(a);
        expect(rebuiltNew).toEqual(b);
      }
    }
  });
});
