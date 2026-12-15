import { describe, expect, it } from "vitest";

import { parsePatch } from "@/lib/patch";
import { searchDiff } from "./GitPane";

const patch = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,2 @@
 const keep = 1;
-const Old = 2;
+const fresh = 2;
diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1 +1 @@
-hello
+hello world
`;

const files = parsePatch(patch).map((p) => ({ stat: { path: p.path, added: 1, removed: 1, untracked: false, binary: false }, patch: p }));

describe("searchDiff", () => {
  it("finds lines in any case across files, and files by their path", () => {
    expect(searchDiff(files, "old").matches.map((m) => m.line.text)).toEqual(["const Old = 2;"]);
    const hello = searchDiff(files, "HELLO");
    expect(hello.matches.map((m) => m.file)).toEqual([1, 1]);
    const byPath = searchDiff(files, "readme");
    expect(byPath.matches).toEqual([]);
    expect([...byPath.files]).toEqual([1]);
  });

  it("finds nothing for a blank query", () => {
    expect(searchDiff(files, "  ").files.size).toBe(0);
  });
});
