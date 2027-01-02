import { describe, expect, it } from "vitest";

import { canStepPromptHistory, extractPromptHistory, INITIAL_HISTORY_STATE, stepPromptHistory } from "./promptHistory";
import type { TranscriptItem } from "@/state/transcript";

describe("extractPromptHistory", () => {
  const items: TranscriptItem[] = [
    { kind: "user", text: "first prompt" },
    { kind: "agent", text: "reply" },
    { kind: "user", text: "   " },
    { kind: "user", text: "first prompt" },
    { kind: "shell", run: 1, command: "git status", output: "", status: "done", code: 0, truncated: false },
    { kind: "shell", run: 2, command: "git status", output: "", status: "done", code: 0, truncated: false },
    { kind: "shell", run: 3, command: "npm test", output: "", status: "done", code: 0, truncated: false },
    { kind: "user", text: "second prompt" },
  ];

  it("extracts user prompts in order, skipping blanks and consecutive duplicates", () => {
    expect(extractPromptHistory(items, "user")).toEqual(["first prompt", "second prompt"]);
  });

  it("includes startingPrompt when not already the latest item", () => {
    expect(extractPromptHistory(items, "user", { kind: "user", text: "third prompt" })).toEqual(["first prompt", "second prompt", "third prompt"]);
    expect(extractPromptHistory(items, "user", { kind: "user", text: "second prompt" })).toEqual(["first prompt", "second prompt"]);
  });

  it("extracts shell commands separately from user prompts", () => {
    expect(extractPromptHistory(items, "shell")).toEqual(["git status", "npm test"]);
  });
});

describe("canStepPromptHistory", () => {
  it("allows ArrowUp on empty text or at the very start when not browsing", () => {
    expect(canStepPromptHistory("", 0, 0, "up", false)).toBe(true);
    expect(canStepPromptHistory("draft", 0, 0, "up", false)).toBe(true);
    expect(canStepPromptHistory("draft", 3, 3, "up", false)).toBe(false);
    expect(canStepPromptHistory("line1\nline2", 7, 7, "up", false)).toBe(false);
  });

  it("never intercepts ArrowDown when not browsing or when text is selected", () => {
    expect(canStepPromptHistory("", 0, 0, "down", false)).toBe(false);
    expect(canStepPromptHistory("draft", 5, 5, "down", false)).toBe(false);
    expect(canStepPromptHistory("hello", 0, 3, "up", true)).toBe(false);
    expect(canStepPromptHistory("hello", 0, 3, "down", true)).toBe(false);
  });

  it("respects first and last lines while browsing multiline entries", () => {
    const multi = "line 1\nline 2\nline 3";
    expect(canStepPromptHistory(multi, 0, 0, "up", true)).toBe(true);
    expect(canStepPromptHistory(multi, 4, 4, "up", true)).toBe(true);
    expect(canStepPromptHistory(multi, 8, 8, "up", true)).toBe(false);
    expect(canStepPromptHistory(multi, 8, 8, "down", true)).toBe(false);
    expect(canStepPromptHistory(multi, multi.length, multi.length, "down", true)).toBe(true);
    expect(canStepPromptHistory("single", 6, 6, "up", true)).toBe(true);
    expect(canStepPromptHistory("single", 6, 6, "down", true)).toBe(true);
  });
});

describe("stepPromptHistory", () => {
  it("walks older entries and restores the unsent draft when stepping back down", () => {
    const history = ["first", "second\nmultiline", "third"];

    const s1 = stepPromptHistory(history, INITIAL_HISTORY_STATE, "wip draft", "up")!;
    expect(s1).toEqual({ state: { index: 2, draft: "wip draft" }, text: "third", caret: 5 });

    const s2 = stepPromptHistory(history, s1.state, s1.text, "up")!;
    expect(s2).toEqual({ state: { index: 1, draft: "wip draft" }, text: "second\nmultiline", caret: 0 });

    const s3 = stepPromptHistory(history, s2.state, s2.text, "up")!;
    expect(s3).toEqual({ state: { index: 0, draft: "wip draft" }, text: "first", caret: 5 });

    // At the oldest entry, ArrowUp is a no-op
    expect(stepPromptHistory(history, s3.state, s3.text, "up")).toBeNull();

    const d1 = stepPromptHistory(history, s3.state, s3.text, "down")!;
    expect(d1).toEqual({ state: { index: 1, draft: "wip draft" }, text: "second\nmultiline", caret: "second\nmultiline".length });

    const d2 = stepPromptHistory(history, d1.state, d1.text, "down")!;
    expect(d2).toEqual({ state: { index: 2, draft: "wip draft" }, text: "third", caret: 5 });

    const restored = stepPromptHistory(history, d2.state, d2.text, "down")!;
    expect(restored).toEqual({ state: INITIAL_HISTORY_STATE, text: "wip draft", caret: "wip draft".length });

    // Past the draft, ArrowDown is a no-op
    expect(stepPromptHistory(history, restored.state, restored.text, "down")).toBeNull();
  });

  it("returns null when history is empty", () => {
    expect(stepPromptHistory([], INITIAL_HISTORY_STATE, "", "up")).toBeNull();
  });
});
