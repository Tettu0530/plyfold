import type { KeptBranch } from "./types";

/**
 * The branches that hold commits found nowhere else, most commits first: the ones deleting with "delete worktree and
 * branch" keeps. A count of 0 means git would delete the branch, so it is left out
 */
export function unmergedBranches<B extends KeptBranch>(list: readonly B[]): B[] {
  return list.filter((b) => b.commits > 0).sort((a, b) => b.commits - a.commits || a.branch.localeCompare(b.branch));
}
