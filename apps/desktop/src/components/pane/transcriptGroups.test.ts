import { describe, expect, it } from "vitest";

import { groupTools } from "@/state/toolGroups";
import type { TranscriptItem } from "@/state/transcript";

const tool = (id: string) => ({ kind: "tool", id }) as unknown as TranscriptItem;
const question = (id: string) => ({ kind: "question", id, question: "Pick one", entries: [], status: "answered" }) as unknown as TranscriptItem;
const agent = (text: string) => ({ kind: "agent", text }) as unknown as TranscriptItem;

describe("groupTools", () => {
  it("groups only tool calls that follow one another", () => {
    const blocks = groupTools([agent("read"), tool("1"), tool("2"), agent("check"), tool("3"), agent("found"), tool("4"), tool("5"), tool("6")]);
    expect(blocks.map((b) => b.kind)).toEqual(["agent", "tools", "agent", "tools", "agent", "tools"]);
    expect(blocks.map((b) => (b.kind === "tools" ? b.tools.length : 0))).toEqual([0, 2, 0, 1, 0, 3]);
  });

  it("keeps user question items independent from surrounding tool groups", () => {
    const blocks = groupTools([tool("1"), tool("2"), question("q1"), tool("3")]);
    expect(blocks.map((b) => b.kind)).toEqual(["tools", "question", "tools"]);
    expect(blocks.map((b) => (b.kind === "tools" ? b.tools.length : 0))).toEqual([2, 0, 1]);
  });
});

describe("groupTools background tasks", () => {
  const task = (id: string) => ({ kind: "background_result", taskId: id }) as unknown as TranscriptItem;
  it("folds a finished background task into the run of calls it follows", () => {
    const blocks = groupTools([tool("1"), task("a"), tool("2"), agent("done"), task("b")]);
    expect(blocks.map((b) => b.kind)).toEqual(["tools", "agent", "background_result"]);
    const group = blocks[0];
    expect(group.kind === "tools" && [group.tools.length, group.tasks.length]).toEqual([2, 1]);
  });
});

describe("groupTools delegate calls", () => {
  const call = (id: string, toolName: string | null, title: string) => ({ kind: "tool", id, toolName, title }) as unknown as TranscriptItem;
  it("gives a delegate call a block of its own, however the agent names the tool", () => {
    const blocks = groupTools([
      call("1", "Bash", "ls"),
      call("2", "mcp__plyfold-mailbox__delegate", "delegate"),
      call("3", null, "plyfold-mailbox.delegate"),
      call("4", "mcp__plyfold-mailbox__list_profiles", "list_profiles"),
    ]);
    expect(blocks.map((b) => (b.kind === "tools" ? `${b.delegate ? "delegate" : "tools"}:${b.tools.length}` : b.kind))).toEqual([
      "tools:1",
      "delegate:1",
      "delegate:1",
      "tools:1",
    ]);
  });
});
