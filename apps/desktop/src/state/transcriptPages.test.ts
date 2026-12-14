import { describe, expect, it } from "vitest";

import { emptyTranscript, type TranscriptItem } from "./transcript";
import { fromPages, toPages } from "./transcriptPages";

const user = (text: string): TranscriptItem => ({ kind: "user", text });
const agent = (text: string): TranscriptItem => ({ kind: "agent", text });

describe("transcript pages", () => {
  it("round-trips a transcript, splitting items at prompts", () => {
    const items: TranscriptItem[] = [];
    for (let turn = 0; turn < 150; turn++) items.push(user(`q${turn}`), agent(`a${turn}`), agent(`b${turn}`));
    const restored = { transcript: { ...emptyTranscript(), items, toolsVersion: 3 }, subagents: [], commands: [{ name: "x", description: "", hint: null }] };
    const pages = toPages(restored);
    expect(pages.length).toBeGreaterThan(2);
    // Every item page starts with a prompt
    for (const page of pages.slice(1)) expect(JSON.parse(page)[0].kind).toBe("user");
    expect(fromPages(pages.map((p) => JSON.parse(p)))).toEqual(restored);
  });

  it("keeps an empty transcript to one page", () => {
    const restored = { transcript: emptyTranscript(), subagents: [], commands: [] };
    expect(toPages(restored)).toHaveLength(1);
    expect(fromPages(toPages(restored).map((p) => JSON.parse(p)))).toEqual(restored);
  });

  it("rejects pages it did not write", () => {
    expect(fromPages(null)).toBeNull();
    expect(fromPages([])).toBeNull();
    expect(fromPages([{ transcript: {} }])).toBeNull();
    expect(fromPages([{ transcript: {}, subagents: [], commands: [] }, { not: "an array" }])).toBeNull();
  });
});
