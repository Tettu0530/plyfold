import { describe, expect, it } from "vitest";

import type { SessionRecord, UnmergedBranch } from "./types";
import { mergedIds, mergeState, worktreeSessions } from "./worktreeCleanup";

const rec = (id: string, over: Partial<SessionRecord> = {}) =>
  ({ id, title: id, updated_at: 0, worktree_path: `/wt/${id}`, chat: false, ...over }) as SessionRecord;
const branch = (id: string, commits: number): UnmergedBranch => ({ id, branch: `plyfold/${id}`, commits, against: "origin/main" });

describe("worktreeSessions", () => {
  it("lists sessions that own a worktree, idle longest first, trashed ones included", () => {
    const records = {
      a: rec("a", { updated_at: 30 }),
      b: rec("b", { updated_at: 10, trashed_at: 5 }),
      chat: rec("chat", { chat: true }),
      side: rec("side", { side_of: "a" }),
      plain: rec("plain", { worktree_path: null }),
    };
    expect(worktreeSessions(records).map((r) => r.id)).toEqual(["b", "a"]);
  });
});

describe("mergeState", () => {
  it("follows git branch -d: no commits elsewhere is merged", () => {
    expect(mergeState(branch("a", 0))).toEqual({ kind: "merged", against: "origin/main" });
    expect(mergeState(branch("a", 3))).toEqual({ kind: "unmerged", against: "origin/main", commits: 3 });
    expect(mergeState(undefined)).toEqual({ kind: "unknown" });
    expect(mergedIds(["a", "b", "c"], { a: branch("a", 0), b: branch("b", 1) })).toEqual(["a"]);
  });
});
