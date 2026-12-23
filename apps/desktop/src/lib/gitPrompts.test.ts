import { describe, expect, it } from "vitest";

import { fixChecksPrompt, resolvePrompt } from "./gitPrompts";
import type { PullRequest } from "./types";

// Shows which message was asked for and with what, so the tests read the pieces put together
const t = (key: string, params?: Record<string, string | number>) => `[${key}]${params ? JSON.stringify(params) : ""}`;

const pr: PullRequest = {
  number: 7,
  url: "https://github.com/o/r/pull/7",
  title: "x",
  state: "OPEN",
  draft: false,
  review: null,
  checks: { passed: 1, failed: 2, pending: 0 },
  failing: [],
};

describe("resolvePrompt", () => {
  it("lists the conflicted files for the operation and adds git's output when known", () => {
    expect(resolvePrompt(t, { operation: "rebase", files: ["a.ts", "b.ts"] })).toBe(
      `[pane.gitResolveRebasePrompt]${JSON.stringify({ files: "- a.ts\n- b.ts" })}`,
    );
    const merge = resolvePrompt(t, { operation: "merge", files: [] }, "  CONFLICT (content)\n");
    expect(merge).toBe(
      `[pane.gitResolveMergePrompt]${JSON.stringify({ files: "-" })}\n\n[pane.gitPromptOutput]${JSON.stringify({ output: "CONFLICT (content)" })}`,
    );
    expect(resolvePrompt(t, { operation: "merge", files: ["a"] }, "  ")).not.toContain("gitPromptOutput");
  });
});

describe("fixChecksPrompt", () => {
  it("names the failed checks and the plugins reporting a failure", () => {
    const text = fixChecksPrompt(
      t,
      {
        ...pr,
        failing: [
          { name: "CI / test", url: "https://ci/1" },
          { name: "lint", url: null },
        ],
      },
      [
        { plugin: "Buildkite", state: "fail", label: "build #4", url: "https://bk/4" },
        { plugin: "Tracker", state: "pass", label: null, url: null },
      ],
    );
    expect(text).toBe(
      `[pane.gitFixChecksPrompt]${JSON.stringify({ number: 7, url: pr.url, checks: "- CI / test (https://ci/1)\n- lint\n- Buildkite: build #4 (https://bk/4)" })}`,
    );
  });

  it("says how many failed when no names are known", () => {
    expect(fixChecksPrompt(t, pr)).toContain(JSON.stringify(`[pane.gitFailedChecksCount]${JSON.stringify({ count: 2 })}`).slice(1, -1));
  });
});
