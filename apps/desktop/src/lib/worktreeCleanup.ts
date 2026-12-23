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

/** The sessions among `ids` whose branches are fully merged */
export function mergedIds(ids: readonly string[], branches: Record<string, UnmergedBranch>): string[] {
  return ids.filter((id) => mergeState(branches[id]).kind === "merged");
}
