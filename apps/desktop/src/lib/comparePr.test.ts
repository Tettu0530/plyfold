import { describe, expect, it } from "vitest";

import { comparisonPrDraft, type ComparisonPrInput } from "./comparePr";
import type { VerifyResult } from "./types";

// Shows which message was asked for and with what, so the tests read the pieces put together
const t = (key: string, params?: Record<string, string | number>) => `[${key}]${params ? JSON.stringify(params) : ""}`;

const check = (command: string, status: VerifyResult["status"]): VerifyResult => ({
  command,
  status,
  exit_code: status === "passed" ? 0 : 1,
  duration_ms: 10,
  output: "",
  truncated: false,
});

const input: ComparisonPrInput = {
  title: "  Fix the parser ",
  prompt: "Fix the parser\n\nKeep the API",
  candidate: "Candidate 2 (work)",
  candidates: ["Candidate 1 (codex)", "Candidate 2 (work)"],
  combined: false,
  verdictBy: null,
  reason: "",
  checks: [],
  diff: null,
};

describe("comparisonPrDraft", () => {
  it("quotes the prompt and names the taken candidate among all of them", () => {
    const { title, body } = comparisonPrDraft(t, input);
    expect(title).toBe("Fix the parser");
    expect(body).toContain("## [compare.prPromptHeading]\n\n> Fix the parser\n>\n> Keep the API");
    expect(body).toContain(`[compare.prChosen]${JSON.stringify({ candidate: "Candidate 2 (work)", count: 2 })}`);
    expect(body).toContain("- Candidate 1 (codex)\n- Candidate 2 (work)");
    expect(body).not.toContain("prChecksHeading");
    expect(body).not.toContain("prChangesHeading");
    expect(body).not.toContain("prVerdict");
  });

  it("adds the verdict, the reason, a combined note, the passed checks and the diff size", () => {
    const { body } = comparisonPrDraft(t, {
      ...input,
      combined: true,
      verdictBy: "review",
      reason: " smaller diff ",
      checks: [check("npm test", "passed"), check("cargo `test`", "passed"), check("lint", "failed")],
      diff: { files: 3, added: 10, removed: 2 },
    });
    expect(body).toContain("[compare.prCombined]");
    expect(body).toContain(`[compare.prVerdict]${JSON.stringify({ profile: "review" })}`);
    expect(body).toContain(`[compare.prReason]${JSON.stringify({ reason: "smaller diff" })}`);
    expect(body).toContain("## [compare.prChecksHeading]\n\n- `npm test`\n- `cargo 'test'`");
    expect(body).not.toContain("lint");
    expect(body).toContain(`[compare.prDiff]${JSON.stringify({ files: 3, added: 10, removed: 2, count: 3 })}`);
  });

  it("says so when checks ran and none passed, and leaves out an empty prompt", () => {
    const { body } = comparisonPrDraft(t, { ...input, prompt: "  ", checks: [check("npm test", "failed")] });
    expect(body).toContain("## [compare.prChecksHeading]\n\n[compare.prNoChecksPassed]");
    expect(body).not.toContain("prPromptHeading");
  });
});
