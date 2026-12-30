import { describe, expect, it } from "vitest";

import { gitAllows, nextGitStep, type NextStepInput } from "./gitNextStep";
import type { GitInfo, PullRequest, WtStatus } from "./types";

const info: NextStepInput["info"] = {
  branch: "plyfold/s1",
  upstream: "origin/plyfold/s1",
  upstream_gone: null,
  ahead: 0,
  behind: 0,
  ahead_base: 2,
  changed: 0,
  remote_url: "git@github.com:o/r.git",
  conflict: null,
};
const base: NextStepInput = { info, busy: false, managed: true, onSessionBranch: true, worktree: { commits: 2, merged: false }, pr: null, prFailed: false };
const pr = (over: Partial<PullRequest> = {}): PullRequest => ({
  number: 7,
  url: "https://github.com/o/r/pull/7",
  title: "x",
  state: "OPEN",
  draft: false,
  review: null,
  checks: { passed: 1, failed: 0, pending: 0 },
  failing: [],
  ...over,
});
const step = (over: Partial<NextStepInput>, infoOver: Partial<NextStepInput["info"]> = {}) => nextGitStep({ ...base, ...over, info: { ...info, ...infoOver } });

describe("nextGitStep", () => {
  it("puts a conflict first, even during a turn", () => {
    expect(step({ busy: true }, { conflict: { operation: "rebase", files: ["a"] }, branch: null, changed: 3 })).toEqual({ kind: "resolve" });
  });

  it("says why nothing can be done during a turn, on a detached HEAD or another branch", () => {
    expect(step({ busy: true }, { changed: 2 })).toEqual({ kind: "none", reason: "busy" });
    expect(step({}, { branch: null })).toEqual({ kind: "none", reason: "detached" });
    expect(step({ onSessionBranch: false })).toEqual({ kind: "none", reason: "otherBranch" });
  });

  it("commits uncommitted changes before anything on the remote", () => {
    expect(step({}, { changed: 1, ahead: 1, behind: 1 })).toEqual({ kind: "commit" });
  });

  it("pushes and opens a PR in one step when there is none", () => {
    expect(step({}, { upstream: null, ahead_base: 2 })).toEqual({ kind: "createPr", push: true });
    expect(step({}, { ahead: 1 })).toEqual({ kind: "createPr", push: true });
    // Already on the remote: only the PR is missing
    expect(step({})).toEqual({ kind: "createPr", push: false });
    expect(step({ worktree: { commits: 0, merged: false } })).toEqual({ kind: "none", reason: "noCommits" });
  });

  it("does not take a linked PR of another branch for this branch's own", () => {
    const linked = (over: Partial<PullRequest> = {}) => pr({ other_branch: true, ...over });
    expect(step({ pr: pr({ state: "MERGED" }) })).toEqual({ kind: "cleanUp" });
    expect(step({ pr: linked({ state: "MERGED" }) })).toEqual({ kind: "none", reason: "merged" });
    expect(step({ pr: linked({ checks: { passed: 0, failed: 1, pending: 0 } }) })).toEqual({ kind: "fixChecks" });
    const worktree = { commits: 2, merged: false, dirty: false, target: "main" } as WtStatus;
    const can = (known: PullRequest) => gitAllows({ info: info as GitInfo, onSessionBranch: true, worktree, pr: known });
    expect(can(linked({ state: "MERGED" }))).toMatchObject({ createPr: true, merge: true });
    expect(can(pr({ state: "MERGED" }))).toMatchObject({ createPr: false, merge: false });
  });

  it("syncs a branch that both sides moved on, and pulls one only the remote moved", () => {
    expect(step({ pr: pr() }, { ahead: 2, behind: 1 })).toEqual({ kind: "sync" });
    expect(step({ pr: pr() }, { behind: 3 })).toEqual({ kind: "pull" });
  });

  it("follows the PR: push new commits, fix failing checks, then wait", () => {
    expect(step({ pr: pr() }, { ahead: 1 })).toEqual({ kind: "push" });
    expect(step({ pr: pr({ checks: { passed: 1, failed: 1, pending: 1 } }) })).toEqual({ kind: "fixChecks" });
    expect(step({ pr: pr({ checks: { passed: 1, failed: 0, pending: 1 } }) })).toEqual({ kind: "none", reason: "checksPending" });
    expect(step({ pr: pr() })).toEqual({ kind: "none", reason: "prOpen" });
    expect(step({ pr: pr({ state: "CLOSED" }) })).toEqual({ kind: "none", reason: "prClosed" });
  });

  it("cleans up once merged, on the host or into the target", () => {
    expect(step({ pr: pr({ state: "MERGED" }) }, { upstream: null, upstream_gone: "origin/plyfold/s1" })).toEqual({ kind: "cleanUp" });
    expect(step({ worktree: { commits: 2, merged: true } }, { remote_url: null })).toEqual({ kind: "cleanUp" });
    // Without a worktree of its own there is nothing to clean up
    expect(step({ managed: false, worktree: null, pr: pr({ state: "MERGED" }) })).toEqual({ kind: "none", reason: "merged" });
  });

  it("explains a missing remote and a PR it could not look up", () => {
    expect(step({}, { remote_url: null })).toEqual({ kind: "none", reason: "noRemote" });
    expect(step({ pr: undefined })).toEqual({ kind: "none", reason: "prLoading" });
    expect(step({ pr: undefined, prFailed: true })).toEqual({ kind: "none", reason: "prFailed" });
    expect(step({ pr: undefined, prFailed: true }, { ahead: 1 })).toEqual({ kind: "push" });
  });

  it("pushes from the repository folder itself, where no PR is opened", () => {
    const repo = { managed: false, worktree: null };
    expect(step({ ...repo, pr: undefined }, { ahead: 1 })).toEqual({ kind: "push" });
    expect(step({ ...repo }, { ahead: 1 })).toEqual({ kind: "push" });
    expect(step({ ...repo })).toEqual({ kind: "none", reason: "upToDate" });
  });
});

describe("gitAllows", () => {
  const worktree: WtStatus = { dirty: false, commits: 2, target: "main", checked_out: "main", merged: false, on_session_branch: true };
  const allows = (over: Partial<GitInfo> = {}, rest: Partial<Parameters<typeof gitAllows>[0]> = {}) => {
    const can = gitAllows({ info: { ...info, commits: [], ...over } as GitInfo, onSessionBranch: true, worktree, pr: null, ...rest });
    return Object.entries(can)
      .filter(([, yes]) => yes)
      .map(([name]) => name);
  };

  it("offers a PR and a merge for a clean branch, and a commit first for changed files", () => {
    expect(allows()).toEqual(["createPr", "merge"]);
    expect(allows({ changed: 1 }, { worktree: { ...worktree, dirty: true } })).toEqual(["commit"]);
    expect(allows({}, { pr: pr() })).toEqual(["merge"]);
    expect(allows({}, { pr: undefined })).toEqual(["merge"]);
    expect(allows({}, { pr: pr({ state: "MERGED" }) })).toEqual([]);
  });

  it("pushes, pulls or syncs by which side has new commits", () => {
    const folder = { worktree: null };
    expect(allows({ ahead: 1 }, folder)).toEqual(["push"]);
    expect(allows({ behind: 1 }, folder)).toEqual(["pull", "sync"]);
    expect(allows({ ahead: 1, behind: 1 }, folder)).toEqual(["sync"]);
    expect(allows({ ahead: 1, remote_url: null }, folder)).toEqual([]);
  });

  it("allows nothing on another branch or while a conflict is open", () => {
    expect(allows({ changed: 1, ahead: 1 }, { onSessionBranch: false })).toEqual([]);
    expect(allows({ changed: 1, ahead: 1, conflict: { operation: "merge", files: ["a"] } })).toEqual([]);
  });
});
