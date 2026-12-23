import { describe, expect, it } from "vitest";

import type { SessionRecord } from "@/lib/types";
import { comparisonMatches, comparisonsOf, fileMatches, sessionMatches } from "./jump";
import { addRecentFile, joinPath, parseRecentFiles } from "./recentFiles";

const rec = (id: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  title: `Session ${id}`,
  profile: "claude",
  agent: "claude",
  repo_path: "/code/plyfold",
  worktree_path: null,
  branch: "plyfold/feature-x",
  base_ref: null,
  acp_session_id: null,
  status: "idle",
  created_at: 0,
  updated_at: 0,
  ...extra,
});

describe("sessionMatches", () => {
  it("matches title, repository and branch, ignoring case", () => {
    const r = rec("a");
    expect(sessionMatches(r, "")).toBe(true);
    expect(sessionMatches(r, "SESSION a")).toBe(true);
    expect(sessionMatches(r, "feature-x")).toBe(true);
    expect(sessionMatches(r, "plyfold")).toBe(true);
    expect(sessionMatches(r, "My repo", "my repo")).toBe(true);
    expect(sessionMatches(r, "nothing")).toBe(false);
  });
});

describe("comparisonsOf", () => {
  it("groups sessions started together, first started first, latest comparison first", () => {
    const records = [
      rec("a", { run_group: "g1", created_at: 2, updated_at: 5 }),
      rec("b", { run_group: "g1", created_at: 1, updated_at: 1, title: "First" }),
      rec("c", { run_group: "g2", created_at: 1, updated_at: 9 }),
      rec("d", { run_group: "g2", created_at: 2, updated_at: 1, trashed_at: 3 }),
      rec("e", { run_group: "g3", created_at: 1, updated_at: 10 }),
      rec("f", { run_group: "g3", created_at: 2, updated_at: 1 }),
    ];
    const out = comparisonsOf(records);
    // g2 has one session left out of the trash: not a comparison any more
    expect(out.map((c) => c.group)).toEqual(["g3", "g1"]);
    expect(out[1].title).toBe("First");
    expect(out[1].sessions.map((s) => s.id)).toEqual(["b", "a"]);
    expect(comparisonMatches(out[1], "first")).toBe(true);
    expect(comparisonMatches(out[1], "zzz")).toBe(false);
  });
});

describe("recent files", () => {
  it("keeps one entry per path, newest first, up to the limit", () => {
    let list = addRecentFile([], { path: "/a", session: null, at: 1 });
    list = addRecentFile(list, { path: "/b", session: "s", at: 2 });
    list = addRecentFile(list, { path: "/a", session: "s", at: 3 }, 2);
    expect(list.map((f) => f.path)).toEqual(["/a", "/b"]);
    expect(addRecentFile(list, { path: "/c", session: null, at: 4 }, 2).map((f) => f.path)).toEqual(["/c", "/a"]);
  });

  it("joins explorer paths and reads back only well-formed entries", () => {
    expect(joinPath("/r/", "src/a.ts")).toBe("/r/src/a.ts");
    expect(joinPath("C:\\r", "src/a.ts")).toBe("C:\\r\\src/a.ts");
    expect(parseRecentFiles([{ path: "/a", session: null, at: 1 }, { path: 3 }, null])).toEqual([{ path: "/a", session: null, at: 1 }]);
    expect(parseRecentFiles("x")).toEqual([]);
    expect(fileMatches({ path: "/r/src/Store.ts", session: null, at: 1 }, "store")).toBe(true);
  });
});
