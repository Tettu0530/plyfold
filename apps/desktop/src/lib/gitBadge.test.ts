import { describe, expect, it } from "vitest";

import { gitFacts } from "./gitBadge";
import type { GitInfo, PullRequest } from "./types";

const info: Parameters<typeof gitFacts>[0] & object = {
  branch: "plyfold/s1",
  upstream: "origin/plyfold/s1",
  upstream_gone: null,
  ahead: 0,
  ahead_base: 2,
  changed: 0,
  remote_url: "git@github.com:o/r.git",
  conflict: null,
};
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
const kinds = (over: Partial<GitInfo>, p?: PullRequest | null) => gitFacts({ ...info, ...over }, p).map((f) => f.kind);

describe("gitFacts", () => {
  it("says nothing for a clean, pushed branch without a PR, or before the first read", () => {
    expect(gitFacts(info, null)).toEqual([]);
    expect(gitFacts(null, null)).toEqual([]);
    expect(kinds({}, pr({ state: "CLOSED" }))).toEqual([]);
  });

  it("counts uncommitted files and commits to push, but not without a remote", () => {
    expect(gitFacts({ ...info, changed: 3, ahead: 2 }, null)).toEqual([
      { kind: "changes", count: 3 },
      { kind: "ahead", count: 2 },
    ]);
    // Never pushed: every commit since the base is unpushed
    expect(gitFacts({ ...info, upstream: null }, null)).toEqual([{ kind: "ahead", count: 2 }]);
    expect(kinds({ upstream: null, remote_url: null })).toEqual([]);
    // Pushed, then deleted on the remote (merged): nothing to push
    expect(kinds({ upstream: null, upstream_gone: "origin/plyfold/s1" })).toEqual([]);
  });

  it("puts a conflict first and a merged PR next", () => {
    expect(kinds({ conflict: { operation: "merge", files: ["a"] }, changed: 1 }, pr({ state: "MERGED" }))).toEqual(["conflict", "merged", "changes"]);
  });

  it("puts an open PR with failing checks before local work, and one that is fine after it", () => {
    expect(kinds({ changed: 1, ahead: 1 }, pr({ checks: { passed: 0, failed: 1, pending: 1 } }))).toEqual(["pr", "changes", "ahead"]);
    expect(kinds({ changed: 1, ahead: 1 }, pr())).toEqual(["changes", "ahead", "pr"]);
    expect(gitFacts(info, pr({ draft: true, checks: { passed: 0, failed: 0, pending: 2 } }))).toEqual([
      { kind: "pr", number: 7, draft: true, checks: "pending" },
    ]);
    expect(gitFacts(info, pr({ checks: { passed: 0, failed: 0, pending: 0 } }))).toEqual([{ kind: "pr", number: 7, draft: false, checks: null }]);
  });
});
