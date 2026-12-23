import { describe, expect, it } from "vitest";

import type { TranscriptItem } from "@/state/transcript";
import { touchedInTurn } from "./agentTouch";

const tool = (path: string | null, diffs: string[] = []): TranscriptItem =>
  ({
    kind: "tool",
    id: "t",
    title: "",
    toolKind: "edit",
    status: "in_progress",
    diffs: diffs.map((p) => ({ path: p, oldText: "", newText: "" })),
    command: null,
    path,
    note: null,
    stream: "",
    result: "",
    exitCode: null,
    toolName: null,
    background: false,
    refs: [],
    startedAt: null,
    endedAt: null,
  }) as TranscriptItem;

describe("touchedInTurn", () => {
  it("finds the file among the current turn's tool calls", () => {
    const items: TranscriptItem[] = [{ kind: "user", text: "go" }, tool("/w/other.md"), tool(null, ["/w/docs/a.md"])];
    expect(touchedInTurn(items, "/w/docs/a.md", "/w")).toBe(true);
    expect(touchedInTurn(items, "/w/docs/b.md", "/w")).toBe(false);
    // A relative path is taken from the working folder
    expect(touchedInTurn([{ kind: "user", text: "go" }, tool("docs/a.md")], "/w/docs/a.md", "/w")).toBe(true);
  });

  it("ignores earlier turns", () => {
    const items: TranscriptItem[] = [
      tool("/w/a.md"),
      { kind: "stats", stats: null, stopReason: "end_turn", error: null, endedAt: 1 },
      { kind: "agent", text: "next" },
    ];
    expect(touchedInTurn(items, "/w/a.md", "/w")).toBe(false);
    expect(touchedInTurn([tool("/w/a.md"), { kind: "user", text: "again" }], "/w/a.md", "/w")).toBe(false);
  });
});
