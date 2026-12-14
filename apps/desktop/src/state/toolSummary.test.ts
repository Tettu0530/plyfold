import { describe, expect, it } from "vitest";

import { namedTool, summarizeTools } from "./toolSummary";
import type { BackgroundTaskResult, ToolCall } from "./transcript";

const tool = (over: Partial<ToolCall>): ToolCall => ({
  kind: "tool",
  id: "t",
  title: "",
  toolKind: "other",
  status: "completed",
  diffs: [],
  command: null,
  path: null,
  note: null,
  stream: "",
  result: "",
  exitCode: null,
  toolName: null,
  background: false,
  refs: [],
  startedAt: null,
  endedAt: null,
  ...over,
});

describe("summarizeTools", () => {
  it("names created and edited files and counts added lines", () => {
    const sum = summarizeTools([
      tool({ toolKind: "edit", diffs: [{ path: "/a/layers.py", oldText: null, newText: "x\ny\n" }] }),
      tool({ toolKind: "edit", diffs: [{ path: "/a/main.py", oldText: "a\n", newText: "a\nb\n" }] }),
    ]);
    expect(sum.created).toEqual(["layers.py"]);
    expect(sum.edited).toEqual(["main.py"]);
    expect(sum.added).toBe(3);
  });

  it("counts commands and groups other tools by server", () => {
    const sum = summarizeTools([
      tool({ toolKind: "execute" }),
      tool({ toolKind: "execute" }),
      tool({ toolName: "mcp__BlenderMCP__look" }),
      tool({ toolName: "mcp__BlenderMCP__exec" }),
    ]);
    expect(sum.commands).toBe(2);
    expect(sum.named).toEqual([{ name: "BlenderMCP", count: 2 }]);
  });

  it("counts finished background tasks", () => {
    const task = (state: BackgroundTaskResult["state"]) =>
      ({ kind: "background_result", taskId: "1", taskType: "shell", state, description: "", summary: "" }) as BackgroundTaskResult;
    const sum = summarizeTools([], [task("completed"), task("failed")]);
    expect([sum.tasksDone, sum.tasksFailed]).toEqual([1, 1]);
  });

  it("falls back to the title's prefix", () => {
    expect(namedTool({ toolName: null, title: "Server: look" })).toBe("Server");
  });
});
