import { describe, expect, it } from "vitest";
import { groupTools, updateSegments, type SegmentsCache } from "./toolGroups";
import type { ToolCall, TranscriptItem } from "./transcript";

const user = (text: string): TranscriptItem => ({ kind: "user", text });
const agent = (text: string): TranscriptItem => ({ kind: "agent", text });
const tool = (id: string, status = "completed"): ToolCall => ({
  kind: "tool",
  id,
  title: id,
  toolKind: "read",
  status,
  diffs: [],
  command: null,
  path: null,
  note: null,
  stream: "",
  result: "",
  exitCode: 0,
  toolName: "Read",
  background: false,
  refs: [],
  startedAt: 1,
  endedAt: 2,
});

function fullSegments(items: TranscriptItem[]) {
  const blocks = groupTools(items);
  const out: ReturnType<typeof groupTools>[] = [];
  for (const b of blocks) {
    if (b.kind === "user" || b.kind === "session_received" || out.length === 0) out.push([b]);
    else out[out.length - 1].push(b);
  }
  return out;
}

describe("updateSegments", () => {
  it("reuses unchanged prefix segment references while streaming the tail turn", () => {
    const items1: TranscriptItem[] = [user("q1"), tool("t1"), tool("t2"), agent("a1"), user("q2"), tool("t3"), agent("hel")];
    const cache1 = updateSegments(null, items1);
    expect(cache1.segments.map((s) => s.blocks)).toEqual(fullSegments(items1));

    // Streaming text chunk updates only the last item
    const items2 = [...items1.slice(0, -1), agent("hello")];
    const cache2 = updateSegments(cache1, items2);
    expect(cache2.reusedCount).toBe(1);
    expect(cache2.segments[0]).toBe(cache1.segments[0]);
    expect(cache2.segments[0].blocks).toBe(cache1.segments[0].blocks);
    expect(cache2.segments.map((s) => s.blocks)).toEqual(fullSegments(items2));

    // Starting a new turn reuses all earlier turns
    const items3 = [...items2, user("q3")];
    const cache3 = updateSegments(cache2, items3);
    expect(cache3.reusedCount).toBe(2);
    expect(cache3.segments[0]).toBe(cache2.segments[0]);
    expect(cache3.segments[1]).toBe(cache2.segments[1]);
    expect(cache3.segments.map((s) => s.blocks)).toEqual(fullSegments(items3));
  });

  it("matches full rebuild when an earlier item changes (e.g. plan replacement or background result)", () => {
    let cache: SegmentsCache | null = null;
    const steps: TranscriptItem[][] = [
      [user("q1"), { kind: "plan", entries: [{ content: "a", status: "pending" }] }, agent("a1"), user("q2"), tool("t1"), agent("a2")],
      // Replace plan (removes item at index 1 and appends a new plan at the end)
      [user("q1"), agent("a1"), user("q2"), tool("t1"), agent("a2"), { kind: "plan", entries: [{ content: "a", status: "completed" }] }],
      // Append background_result right after a tool
      [user("q1"), tool("t1"), { kind: "background_result", taskId: "b1", taskType: "bash", state: "completed", description: "run", summary: "ok" }],
      // Clear transcript
      [],
    ];
    for (const items of steps) {
      cache = updateSegments(cache, items);
      expect(cache.segments.map((s) => s.blocks)).toEqual(fullSegments(items));
    }
  });
});
