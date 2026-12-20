// What a run of tool calls did, in words a person can scan: which files were written, how many commands ran, which
// tools were used. This replaces a bare "N tool calls" in the transcript.
import { lineDiff } from "@/lib/lineDiff";
import { fileNameOf } from "@/lib/urls";
import type { BackgroundTaskResult, ToolCall } from "./transcript";

export interface ToolSummary {
  created: string[];
  edited: string[];
  commands: number;
  /** What the agent said each command was for (Claude's `description`), where it said */
  commandNotes: string[];
  reads: number;
  searches: number;
  fetches: number;
  /** Other tools by name, in the order first used */
  named: { name: string; count: number }[];
  added: number;
  removed: number;
  tasksDone: number;
  tasksFailed: number;
}

/** A readable name for a tool that is not one of the built-in kinds: the MCP server, or the tool's own name */
export function namedTool(tool: Pick<ToolCall, "toolName" | "title">): string {
  const mcp = /^mcp__(.+?)__/.exec(tool.toolName ?? "");
  if (mcp) return mcp[1];
  const fromTitle = /^([^:]+):\s/.exec(tool.title);
  if (fromTitle) return fromTitle[1].trim();
  return tool.toolName ?? (tool.title.split(/\s+/)[0] || "tool");
}

type ToolDiff = ToolCall["diffs"][number];

/**
 * Lines added and removed by one diff. A diff object is kept as is while other tools in its group update, so the line
 * diff is worked out once per diff instead of again for the whole group on every streamed tool event
 */
const statByDiff = new WeakMap<ToolDiff, { added: number; removed: number }>();
function diffStat(diff: ToolDiff): { added: number; removed: number } {
  let stat = statByDiff.get(diff);
  if (!stat) {
    const { added, removed } = lineDiff(diff.oldText, diff.newText, 0);
    stat = { added, removed };
    statByDiff.set(diff, stat);
  }
  return stat;
}

export function summarizeTools(tools: ToolCall[], tasks: BackgroundTaskResult[] = []): ToolSummary {
  const out: ToolSummary = {
    created: [],
    edited: [],
    commands: 0,
    commandNotes: [],
    reads: 0,
    searches: 0,
    fetches: 0,
    named: [],
    added: 0,
    removed: 0,
    tasksDone: 0,
    tasksFailed: 0,
  };
  const files = new Set<string>();
  const touch = (list: string[], path: string) => {
    const name = fileNameOf(path);
    if (files.has(name)) return;
    files.add(name);
    list.push(name);
  };
  for (const tool of tools) {
    if (tool.diffs.length > 0) {
      for (const diff of tool.diffs) {
        touch((diff.omitted ? diff.omitted.created : diff.oldText === null) ? out.created : out.edited, diff.path);
        const stat = diff.omitted ?? diffStat(diff);
        out.added += stat.added;
        out.removed += stat.removed;
      }
      continue;
    }
    switch (tool.toolKind) {
      case "edit":
      case "delete":
      case "move":
        if (tool.path) touch(out.edited, tool.path);
        else out.named = bump(out.named, namedTool(tool));
        break;
      case "execute":
        out.commands++;
        if (tool.note) out.commandNotes.push(tool.note);
        break;
      case "read":
        out.reads++;
        break;
      case "search":
        out.searches++;
        break;
      case "fetch":
        out.fetches++;
        break;
      default:
        out.named = bump(out.named, namedTool(tool));
    }
  }
  for (const task of tasks) {
    if (task.state === "completed") out.tasksDone++;
    else out.tasksFailed++;
  }
  return out;
}

function bump(list: { name: string; count: number }[], name: string) {
  const found = list.find((x) => x.name === name);
  if (found) return list.map((x) => (x === found ? { ...x, count: x.count + 1 } : x));
  return [...list, { name, count: 1 }];
}
