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
const blockCache = new WeakMap<TranscriptItem, NonToolBlock>();

export function groupTools(items: TranscriptItem[]): ((TranscriptItem & { itemIndex: number }) | ToolGroup)[] {
  const grouped: ((TranscriptItem & { itemIndex: number }) | ToolGroup)[] = [];
  let group: ToolGroup | undefined;
  for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
    const item = items[itemIndex];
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
