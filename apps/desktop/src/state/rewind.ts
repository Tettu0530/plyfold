// Rewinding a session to one of its messages: what the new session is given. The engine starts it (see plyfold-core's
// rewind); here the transcript is read for the exchanges before the message and the folder before its turn

import type { RewindTurn } from "@/lib/types";
import type { TranscriptItem } from "./transcript";

/** Marks the context block a rewound session's first prompt carries (REWIND_CONTEXT_TAG in plyfold-core) */
export const REWIND_CONTEXT_TAG = "plyfold-rewind-context";

/** Whether a sent text block is that context rather than the person's words */
export const isRewindContext = (text: string) => text.startsWith(`<${REWIND_CONTEXT_TAG}>`);

export interface RewindPoint {
  /** The message rewound to, put back in the new session's input */
  text: string;
  /** The exchanges before it, oldest first: each message and the agent's last answer to it */
  turns: RewindTurn[];
  /** The folder before the message's turn, as a git tree: the first recorded turn change from the message on starts
   * from it. null when no turn changed files since (the folder as it is now is that folder) */
  tree: string | null;
}

/** null when `index` is not a message the person sent */
export function rewindPoint(items: readonly TranscriptItem[], index: number): RewindPoint | null {
  const item = items[index];
  if (item?.kind !== "user") return null;
  const turns: RewindTurn[] = [];
  for (const it of items.slice(0, index)) {
    if (it.kind === "user" || it.kind === "session_received") {
      turns.push({ user: it.text, agent: "" });
    } else if (it.kind === "agent" && it.text.trim()) {
      if (!turns.length) turns.push({ user: "", agent: "" });
      turns[turns.length - 1].agent = it.text;
    }
  }
  let tree: string | null = null;
  for (const it of items.slice(index + 1)) {
    if (it.kind === "stats" && it.changes) {
      tree = it.changes.before;
      break;
    }
  }
  return { text: item.text, turns, tree };
}
