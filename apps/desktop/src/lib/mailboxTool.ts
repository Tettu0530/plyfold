import type { ToolCall } from "@/state/transcript";

/** A plyfold-mailbox tool's own name ("send_message", "run_workflow" …), or null for any other tool.
 *  The tool name or the whole title must be the mailbox tool itself: a command or a search whose text only mentions
 *  one (`grep run_workflow`) is not a call to it. */
const MAILBOX = /^\s*(?:mcp__)?plyfold[-_]mailbox(?:__|[/:._]\s*)([a-z_]+)\s*$/i;

export function mailboxTool(tool: Pick<ToolCall, "toolName" | "title">): string | null {
  for (const name of [tool.toolName, tool.title]) {
    const m = name ? MAILBOX.exec(name) : null;
    if (m) return m[1].toLowerCase();
  }
  return null;
}
