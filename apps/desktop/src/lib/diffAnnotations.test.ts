import { expect, it } from "vitest";

import { diffAnchor, diffRevision } from "./diffAnnotations";
import { parsePatch } from "./patch";

const [{ path, lines }] = parsePatch(`diff --git a/a.txt b/a.txt
@@ -2,2 +2,2 @@
-old
+new
 context
@@ -50 +50 @@
-other old
+other new
`);

it("anchors reverse ranges to one side and keeps the source text", () => {
  expect(diffAnchor(lines, "base:tree", path, "old", 2, 3)).toEqual({
    path,
    revision: "base:tree",
    side: "old",
    start: 2,
    end: 3,
    excerpt: "old\ncontext",
  });
});

it("starts a new range across a hunk boundary", () => {
  expect(diffAnchor(lines, "base:tree", path, "new", 50, 2)).toMatchObject({
    start: 50,
    end: 50,
    excerpt: "other new",
  });
});

it("gives a diff's revision from what is shown and its patch", () => {
  const patch = "diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n-one\n+two\n";
  expect(diffRevision("working", patch)).toBe(diffRevision("working", patch));
  expect(diffRevision("working", patch)).not.toBe(diffRevision("working", patch.replace("two", "three")));
  expect(diffRevision("working", patch)).not.toBe(diffRevision("branch:refs/heads/main", patch));
  expect(diffRevision("working", "")).toMatch(/^working:0:[0-9a-f]{8}$/);
});
