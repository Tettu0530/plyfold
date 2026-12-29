import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { gitAllows, nextGitStep } from "@/lib/gitNextStep";
import type { GitInfo, PullRequest, WtStatus } from "@/lib/types";
import {
  INFO_FRESH_MS,
  isFresh,
  knownPr,
  noteGitInfo,
  notePrFailed,
  notePullRequest,
  PR_FRESH_MS,
  retryPullRequest,
  stillKnown,
  useGitStatus,
  wantsPr,
  type GitStatusEntry,
} from "./gitStatus";

const info = {
  branch: "plyfold/s1",
  upstream: "origin/plyfold/s1",
  upstream_gone: null,
  remote_url: "git@github.com:o/r.git",
} as GitInfo;
const entry = (over: Partial<GitStatusEntry> = {}): GitStatusEntry => ({ info, version: 1, at: 1000, ...over });

describe("isFresh", () => {
  it("reuses a read from the same generation for a while", () => {
    expect(isFresh(entry(), 1, 1000 + INFO_FRESH_MS - 1)).toBe(true);
    expect(isFresh(entry(), 1, 1000 + INFO_FRESH_MS)).toBe(false);
    expect(isFresh(entry(), 2, 1001)).toBe(false);
    expect(isFresh(undefined, 1, 1001)).toBe(false);
  });
});

describe("wantsPr", () => {
  it("looks up a PR only for a pushed branch", () => {
    expect(wantsPr(entry(), 1, 1000)).toBe(true);
    expect(wantsPr(entry({ info: { ...info, upstream: null } }), 1, 1000)).toBe(false);
    expect(wantsPr(entry({ info: { ...info, upstream: null, upstream_gone: "origin/plyfold/s1" } }), 1, 1000)).toBe(true);
    expect(wantsPr(entry({ info: { ...info, remote_url: null } }), 1, 1000)).toBe(false);
  });

  it("reuses a lookup for the same branch and generation, for longer than a read", () => {
    const looked = entry({ pr: null, prBranch: "plyfold/s1", prVersion: 1, prAt: 1000 });
    expect(wantsPr(looked, 1, 1000 + PR_FRESH_MS - 1)).toBe(false);
    expect(wantsPr(looked, 1, 1000 + PR_FRESH_MS)).toBe(true);
    expect(wantsPr(looked, 2, 1001)).toBe(true);
    expect(wantsPr({ ...looked, prBranch: "plyfold/old" }, 1, 1001)).toBe(true);
  });
});

describe("a lookup that gets no answer", () => {
  const branch = "plyfold/s1";
  const pr = { number: 7, state: "OPEN" } as PullRequest;
  afterEach(() => {
    vi.restoreAllMocks();
    useGitStatus.setState({}, true);
  });

  it("keeps a PR that was known, but not that there was none", () => {
    expect(stillKnown({ branch, pr }, branch)).toBe(pr);
    expect(stillKnown({ branch, pr: null }, branch)).toBeUndefined();
    expect(stillKnown({ branch: "other", pr }, branch)).toBeUndefined();

    noteGitInfo("s", info, 1);
    notePullRequest("s", branch, pr, 1);
    notePrFailed("s", branch, "offline", 1);
    expect(knownPr(useGitStatus.getState().s, branch)).toEqual({ pr, error: "offline" });
    notePullRequest("s", branch, null, 1);
    expect(knownPr(useGitStatus.getState().s, branch)).toEqual({ pr: null, error: undefined });
    notePrFailed("s", branch, "offline", 1);
    expect(knownPr(useGitStatus.getState().s, branch)).toEqual({ pr: undefined, error: "offline" });
  });

  it("is asked again at once when the person says so", async () => {
    noteGitInfo("s", info, 1);
    notePrFailed("s", branch, "signed out", 1);
    const ask = vi.spyOn(api, "pullRequest").mockResolvedValue(pr);
    retryPullRequest("s", 1);
    await vi.waitFor(() => expect(knownPr(useGitStatus.getState().s, branch)).toEqual({ pr, error: undefined }));
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("offers no PR to create", () => {
    const pushed = { ...info, ahead: 0, behind: 0, ahead_base: 1, changed: 0, conflict: null, commits: [] } as unknown as GitInfo;
    const worktree = { dirty: false, commits: 1, merged: false, target: "main" } as WtStatus;
    const at = { info: pushed, onSessionBranch: true, worktree };
    expect(gitAllows({ ...at, pr: null }).createPr).toBe(true);
    expect(gitAllows({ ...at, pr: undefined }).createPr).toBe(false);
    expect(nextGitStep({ ...at, busy: false, managed: true, pr: undefined, prFailed: true })).toEqual({ kind: "none", reason: "prFailed" });
  });
});

describe("knownPr", () => {
  it("is none for a branch that was never pushed, and unknown until a pushed one is looked up", () => {
    const entryOf = (over: Partial<GitInfo>) => entry({ info: { ...info, ...over } });
    expect(knownPr(entryOf({ upstream: null }), "plyfold/s1").pr).toBeNull();
    expect(knownPr(entryOf({}), "plyfold/s1").pr).toBeUndefined();
    expect(knownPr(undefined, "plyfold/s1").pr).toBeUndefined();
  });
});
