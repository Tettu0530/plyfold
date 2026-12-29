import type { SessionRecord, UnmergedBranch } from "./types";

/**
 * The sessions that own a worktree (side chats and reviews use their parent's), the one idle longest first: the
 * likeliest to be done with. Sessions in the trash are included, since their worktrees are still on disk
 */
export function worktreeSessions(records: Record<string, SessionRecord>): SessionRecord[] {
  return Object.values(records)
    .filter((r) => !!r.worktree_path && !r.chat && !r.side_of)
    .sort((a, b) => a.updated_at - b.updated_at || a.id.localeCompare(b.id));
}

/** Where a session's branch stands: every commit is elsewhere (`git branch -d` would delete it), some are not, or unknown */
export type MergeState = { kind: "merged"; against: string } | { kind: "unmerged"; against: string; commits: number } | { kind: "unknown" };

export function mergeState(branch: UnmergedBranch | undefined): MergeState {
  if (!branch) return { kind: "unknown" };
  return branch.commits > 0 ? { kind: "unmerged", against: branch.against, commits: branch.commits } : { kind: "merged", against: branch.against };
}

/** Files with uncommitted changes in each session's worktree: null where git could not tell, missing while it is read */
export type Uncommitted = Record<string, number | null>;

/** The sessions among `ids` that hold nothing deleting would lose: their branches are merged and everything is committed */
export function mergedIds(ids: readonly string[], branches: Record<string, UnmergedBranch>, uncommitted: Uncommitted): string[] {
  return ids.filter((id) => mergeState(branches[id]).kind === "merged" && uncommitted[id] === 0);
}

/** What deleting the worktrees of `ids` loses: how many of them have uncommitted changes, the files in all, and whether some could not be read */
export function uncommittedIn(ids: readonly string[], uncommitted: Uncommitted): { worktrees: number; files: number; unknown: boolean } {
  const counts = ids.map((id) => uncommitted[id]);
  const files = counts.filter((n): n is number => !!n);
  return { worktrees: files.length, files: files.reduce((a, b) => a + b, 0), unknown: counts.includes(null) };
}
