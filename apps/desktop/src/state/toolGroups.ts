// Consecutive tool calls read as one row. Plyfold's own tools that have a card (a delegated session, a workflow, a
// message) stand alone
import { mailboxTool } from "@/lib/mailboxTool";
import type { BackgroundTaskResult, ToolCall, TranscriptItem } from "./transcript";

type Named = Pick<ToolCall, "toolName" | "title">;

export const isDelegateCall = (tool: Named): boolean => mailboxTool(tool) === "delegate";
export const isMailCall = (tool: Named): boolean => mailboxTool(tool) === "send_message";
/** Plyfold's run_workflow tool, however the agent names its MCP tools */
export function isWorkflowCall(tool: Named): boolean {
  const name = mailboxTool(tool);
  return name === "run_workflow" || name === "run_ultra_workflow";
}

/** The session a delegate call started, from the tool's result ({"session": ...}); null until it has answered */
export function delegatedSession(tool: ToolCall): string | null {
  const text = tool.result.trim();
  const start = text.indexOf("{");
  if (start < 0) return null;
  try {
    const value = JSON.parse(text.slice(start)) as { session?: unknown };
    return typeof value.session === "string" ? value.session : null;
  } catch {
    return null;
  }
}

export type ToolGroup = {
  kind: "tools";
  itemIndex: number;
  tools: { tool: ToolCall; itemIndex: number }[];
  /** Background tasks that finished while this run of calls was the latest thing in the turn */
  tasks: { task: BackgroundTaskResult; itemIndex: number }[];
  /** A single delegate call (Plyfold's delegate tool), shown as the delegated session's card */
  delegate?: boolean;
  /** A single run_workflow call, shown as the workflow's card */
  workflow?: boolean;
  /** A single send_message call, shown as the message's card */
  mail?: boolean;
};
type NonToolBlock = Exclude<TranscriptItem, ToolCall> & { itemIndex: number };
export type TranscriptBlock = (TranscriptItem & { itemIndex: number }) | ToolGroup;
const blockCache = new WeakMap<TranscriptItem, NonToolBlock>();

export function groupTools(items: TranscriptItem[], startOffset = 0): TranscriptBlock[] {
  const grouped: TranscriptBlock[] = [];
  let group: ToolGroup | undefined;
  for (let i = 0; i < items.length; i++) {
    const itemIndex = startOffset + i;
    const item = items[i];
    if (item.kind === "tool" && isDelegateCall(item)) {
      group = undefined;
      grouped.push({ kind: "tools", itemIndex, tools: [{ tool: item, itemIndex }], tasks: [], delegate: true });
    } else if (item.kind === "tool" && isWorkflowCall(item)) {
      group = undefined;
      grouped.push({ kind: "tools", itemIndex, tools: [{ tool: item, itemIndex }], tasks: [], workflow: true });
    } else if (item.kind === "tool" && isMailCall(item)) {
      group = undefined;
      grouped.push({ kind: "tools", itemIndex, tools: [{ tool: item, itemIndex }], tasks: [], mail: true });
    } else if (item.kind === "tool") {
      if (!group) {
        group = { kind: "tools", itemIndex, tools: [], tasks: [] };
        grouped.push(group);
      }
      group.tools.push({ tool: item, itemIndex });
    } else if (item.kind === "background_result" && group) {
      group.tasks.push({ task: item, itemIndex });
    } else {
      group = undefined;
      let cached = blockCache.get(item);
      if (!cached || cached.itemIndex !== itemIndex) {
        cached = { ...item, itemIndex } as NonToolBlock;
        blockCache.set(item, cached);
      }
      grouped.push(cached);
    }
  }
  return grouped;
}

export interface SegmentSlice {
  blocks: TranscriptBlock[];
  /** Inclusive start index in `items` */
  startIndex: number;
  /** Inclusive end index in `items` */
  endIndex: number;
}

export interface SegmentsCache {
  items: TranscriptItem[];
  segments: SegmentSlice[];
  /** Number of leading segments reused verbatim from the previous cache */
  reusedCount: number;
}

const isTurnStart = (kind: TranscriptItem["kind"]) => kind === "user" || kind === "session_received";

function blockEndIndex(block: TranscriptBlock): number {
  if (block.kind !== "tools") return block.itemIndex;
  const lastTool = block.tools[block.tools.length - 1].itemIndex;
  const lastTask = block.tasks.length ? block.tasks[block.tasks.length - 1].itemIndex : -1;
  return Math.max(lastTool, lastTask);
}

/**
 * Group tool runs and split the transcript into per-turn segments, reusing unchanged prefix segments from `prev` so
 * streaming updates only regroup the active tail turn instead of scanning the whole conversation.
 */
export function updateSegments(prev: SegmentsCache | null, items: TranscriptItem[]): SegmentsCache {
  if (prev && prev.items === items) {
    return prev.reusedCount === prev.segments.length ? prev : { items, segments: prev.segments, reusedCount: prev.segments.length };
  }
  if (items.length === 0) {
    return { items, segments: [], reusedCount: 0 };
  }

  let keepCount = 0;
  let rebuildFrom = 0;
  if (prev && prev.segments.length > 0) {
    const common = Math.min(prev.items.length, items.length);
    let firstDiff = 0;
    while (firstDiff < common && prev.items[firstDiff] === items[firstDiff]) firstDiff++;
    if (firstDiff === items.length && prev.items.length === items.length) {
      return { items, segments: prev.segments, reusedCount: prev.segments.length };
    }
    // Keep every prefix segment whose items are all before `firstDiff` and whose right boundary still starts a new turn
    // (or ends the transcript), guaranteeing that grouping the tail produces identical blocks.
    while (keepCount < prev.segments.length) {
      const seg = prev.segments[keepCount];
      if (seg.endIndex >= firstDiff) break;
      const nextIndex = seg.endIndex + 1;
      if (nextIndex < items.length && !isTurnStart(items[nextIndex].kind)) break;
      keepCount++;
    }
    rebuildFrom = keepCount > 0 ? prev.segments[keepCount - 1].endIndex + 1 : 0;
  }

  const segments: SegmentSlice[] = keepCount > 0 ? prev!.segments.slice(0, keepCount) : [];
  if (rebuildFrom < items.length) {
    const tailBlocks = groupTools(rebuildFrom === 0 ? items : items.slice(rebuildFrom), rebuildFrom);
    let current: TranscriptBlock[] | null = null;
    for (const block of tailBlocks) {
      if (block.kind === "user" || block.kind === "session_received" || current === null) {
        if (current !== null) {
          segments.push({
            blocks: current,
            startIndex: current[0].itemIndex,
            endIndex: blockEndIndex(current[current.length - 1]),
          });
        }
        current = [block];
      } else {
        current.push(block);
      }
    }
    if (current !== null) {
      segments.push({
        blocks: current,
        startIndex: current[0].itemIndex,
        endIndex: blockEndIndex(current[current.length - 1]),
      });
    }
  }
  return { items, segments, reusedCount: keepCount };
}
