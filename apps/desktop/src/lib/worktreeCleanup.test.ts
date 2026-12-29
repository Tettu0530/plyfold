import { describe, expect, it } from "vitest";

import type { SessionRecord, UnmergedBranch } from "./types";
import { mergedIds, mergeState, uncommittedIn, worktreeSessions } from "./worktreeCleanup";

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

describe("uncommitted changes", () => {
  it("keep a merged worktree out of the merged ones, also while they are read or cannot be", () => {
    const merged = Object.fromEntries(["a", "b", "c", "d"].map((id) => [id, branch(id, 0)]));
    expect(mergedIds(["a", "b", "c", "d"], merged, { a: 0, b: 2, c: null })).toEqual(["a"]);
  });

  it("are counted over the worktrees that would go", () => {
    expect(uncommittedIn(["a", "b", "c"], { a: 0, b: 2, c: 3, other: 9 })).toEqual({ worktrees: 2, files: 5, unknown: false });
    expect(uncommittedIn(["a", "b"], { a: null, b: 0 })).toEqual({ worktrees: 0, files: 0, unknown: true });
  });
});

describe("mergeState", () => {
  it("follows git branch -d: no commits elsewhere is merged", () => {
    expect(mergeState(branch("a", 0))).toEqual({ kind: "merged", against: "origin/main" });
    expect(mergeState(branch("a", 3))).toEqual({ kind: "unmerged", against: "origin/main", commits: 3 });
    expect(mergeState(undefined)).toEqual({ kind: "unknown" });
    expect(mergedIds(["a", "b", "c"], { a: branch("a", 0), b: branch("b", 1) }, { a: 0, b: 0, c: 0 })).toEqual(["a"]);
  });
});
