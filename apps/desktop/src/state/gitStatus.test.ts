import { describe, expect, it } from "vitest";

import type { GitInfo } from "@/lib/types";
import { INFO_FRESH_MS, isFresh, PR_FRESH_MS, wantsPr, type GitStatusEntry } from "./gitStatus";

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
