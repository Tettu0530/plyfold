import { describe, expect, it } from "vitest";

import { summaryFindings } from "./compareSummary";
import type { TranscriptItem } from "@/state/transcript";

const prompt: TranscriptItem = { kind: "user", text: "Summarize" };
const done: TranscriptItem = { kind: "stats", stats: null, stopReason: "end_turn", error: null, endedAt: null };

describe("comparison summary", () => {
  it("keeps grounded references from the first completed answer", () => {
    const answer: TranscriptItem = {
      kind: "agent",
      text: '```json\n{"findings":[{"kind":"differences","text":"Different validators","candidates":[2,"1",1,2,9]},{"kind":"tests","text":"Invalid only","candidates":[0]},{"kind":"unknown","text":"Unsupported","candidates":[1]}]}\n```',
    };
    expect(summaryFindings([prompt, answer, done, prompt, { kind: "agent", text: "Later response" }, done], 2)).toEqual([
      { kind: "differences", text: "Different validators", candidates: [2, 1] },
    ]);
  });

  it("handles malformed or interrupted output without rendering it as a summary", () => {
    const valid: TranscriptItem = { kind: "agent", text: '{"findings":[{"kind":"common","text":"Same API","candidates":[1,2]}]}' };
    expect(summaryFindings([valid, done], 2)).toHaveLength(1);
    expect(summaryFindings([prompt, { kind: "agent", text: "no JSON" }, done], 2)).toEqual([]);
    expect(summaryFindings([prompt, valid], 2)).toEqual([]);
    expect(summaryFindings([prompt, valid, { ...done, stopReason: "cancelled" }], 2)).toEqual([]);
  });
});
