import type { MessageKey } from "@/i18n";
import type { GitInfo, PullRequest, WtStatus } from "./types";

/** Commits on the branch that the remote does not have yet */
export const unpushed = (g: Pick<GitInfo, "upstream" | "upstream_gone" | "ahead" | "ahead_base">) =>
  g.upstream ? g.ahead : g.upstream_gone ? 0 : g.ahead_base;

/** Why the Git pane offers no next step, said in one line */
export type NoStepReason =
  "busy" | "detached" | "otherBranch" | "noRemote" | "noCommits" | "prLoading" | "prFailed" | "checksPending" | "prOpen" | "prClosed" | "merged" | "upToDate";

/** The same, for the person */
export const NO_STEP: Record<NoStepReason, MessageKey> = {
  busy: "diff.busyDuringTurn",
  detached: "pane.gitWhyDetached",
  otherBranch: "diff.branchChanged",
  noRemote: "pane.gitWhyNoRemote",
  noCommits: "pane.gitWhyNoCommits",
  prLoading: "pane.gitWhyPrLoading",
  prFailed: "pane.gitWhyPrFailed",
  checksPending: "pane.gitWhyChecksPending",
  prOpen: "pane.gitWhyPrOpen",
  prClosed: "pane.gitWhyPrClosed",
  merged: "pane.gitWhyMerged",
  upToDate: "pane.gitWhyUpToDate",
};

/** What can be done with the branch as it stands, while no turn runs. `pr`: undefined while it is not known */
export function gitAllows({
  info,
  onSessionBranch,
  worktree,
  pr,
}: {
  info: GitInfo;
  onSessionBranch: boolean;
  worktree: WtStatus | null;
  pr: PullRequest | null | undefined;
}) {
  const { branch, conflict } = info;
  // On the session's branch with a remote and no merge or rebase stopped part way
  const settled = onSessionBranch && !conflict && !!branch && !!info.remote_url;
  const clean = onSessionBranch && !conflict && info.changed === 0 && !!worktree && !worktree.dirty && worktree.commits > 0 && !worktree.merged;
  return {
    commit: !!branch && info.changed > 0 && onSessionBranch && !conflict,
    push: settled && !info.upstream_gone && info.behind === 0 && (unpushed(info) > 0 || (!info.upstream && info.commits.length > 0)),
    pull: settled && info.behind > 0 && info.ahead === 0,
    sync: settled && !!info.upstream && info.behind > 0 && info.changed === 0,
    // Creating a PR pushes the branch first, so one whose remote branch was deleted is pushed again
    createPr: clean && !!info.remote_url && (pr === null || !!pr?.other_branch) && info.behind === 0,
    merge: clean && !!worktree.target && (pr?.state !== "MERGED" || !!pr.other_branch),
  };
}

/** The one thing the Git pane puts forward for the branch as it stands */
export type NextStep =
  /** A merge or rebase stopped on conflicts: have the agent resolve them, or abort */
  | { kind: "resolve" }
  /** Uncommitted changes: the commit box */
  | { kind: "commit" }
  /** No PR yet: push and open one in one go (`push` false when the remote already has every commit) */
  | { kind: "createPr"; push: boolean }
  /** Both this branch and the remote have new commits: pull with rebase, then push */
  | { kind: "sync" }
  | { kind: "pull" }
  | { kind: "push" }
  /** The PR's checks failed: send them to the agent */
  | { kind: "fixChecks" }
  /** Merged: delete the session with its worktree and branch */
  | { kind: "cleanUp" }
  | { kind: "none"; reason: NoStepReason };

export type NextStepInput = {
  info: Pick<GitInfo, "branch" | "upstream" | "upstream_gone" | "ahead" | "behind" | "ahead_base" | "changed" | "remote_url" | "conflict">;
  /** The agent's turn is running */
  busy: boolean;
  /** The session has a worktree of its own (PRs and cleanup work on that) */
  managed: boolean;
  /** The worktree has the session's branch checked out (always true without a worktree) */
  onSessionBranch: boolean;
  /** The worktree's commits since its base and whether they are in the merge target; null while unknown */
  worktree: { commits: number; merged: boolean } | null;
  /** The branch's PR: null for none, undefined while it is being looked up or the lookup failed */
  pr: PullRequest | null | undefined;
  prFailed: boolean;
};

/**
 * What to do next, in this order: a conflict in progress, uncommitted changes, then the remote (sync when both sides
 * moved, pull, push and open a PR), then the PR (failing checks, merged). When nothing applies, why
 */
export function nextGitStep({ info, busy, managed, onSessionBranch, worktree, pr, prFailed }: NextStepInput): NextStep {
  if (info.conflict) return { kind: "resolve" };
  if (busy) return { kind: "none", reason: "busy" };
  if (!info.branch) return { kind: "none", reason: "detached" };
  if (!onSessionBranch) return { kind: "none", reason: "otherBranch" };
  if (info.changed > 0) return { kind: "commit" };
  // Merged locally into the target, or its PR merged on the host: nothing left but to clean up. A linked PR of another
  // branch says nothing about the work here
  if (managed && (worktree?.merged || (pr?.state === "MERGED" && !pr.other_branch))) return { kind: "cleanUp" };
  if (!info.remote_url) return { kind: "none", reason: "noRemote" };
  if (info.ahead > 0 && info.behind > 0) return { kind: "sync" };
  if (info.behind > 0) return { kind: "pull" };
  const ahead = unpushed(info);
  if (pr === undefined) {
    // Without the PR, pushing is still safe to offer; opening one waits for the answer
    if (ahead > 0 && !managed) return { kind: "push" };
    if (prFailed) return ahead > 0 ? { kind: "push" } : { kind: "none", reason: "prFailed" };
    return { kind: "none", reason: "prLoading" };
  }
  if (pr === null) {
    if (managed) {
      if (!worktree) return { kind: "none", reason: "prLoading" };
      if (worktree.commits === 0) return { kind: "none", reason: "noCommits" };
      return { kind: "createPr", push: ahead > 0 || !info.upstream };
    }
    return ahead > 0 ? { kind: "push" } : { kind: "none", reason: "upToDate" };
  }
  if (pr.state === "MERGED") return { kind: "none", reason: "merged" };
  if (pr.state === "CLOSED") return { kind: "none", reason: "prClosed" };
  if (ahead > 0) return { kind: "push" };
  if (pr.checks.failed > 0) return { kind: "fixChecks" };
  if (pr.checks.pending > 0) return { kind: "none", reason: "checksPending" };
  return { kind: "none", reason: "prOpen" };
}
