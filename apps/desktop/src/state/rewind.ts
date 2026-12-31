// Rewinding a session to one of its messages, or forking it at one of its agent's replies: what the new session is
// given. The engine starts it (see plyfold-core's rewind); here the transcript is read for the exchanges up to that
// point and the folder there (before the message's turn, or after the reply's)

import type { RewindTurn } from "@/lib/types";
import type { TranscriptItem } from "./transcript";

/** Marks the context block a rewound session's first prompt carries (REWIND_CONTEXT_TAG in plyfold-core) */
export const REWIND_CONTEXT_TAG = "plyfold-rewind-context";

/** Marks what a side chat's agent is told ahead of each question (SIDE_CHAT_TAG in plyfold-core) */
const SIDE_CHAT_TAG = "plyfold-side-chat";

/** Whether a sent text block is one of Plyfold's own rather than the person's words */
export const isPlyfoldBlock = (text: string) => [REWIND_CONTEXT_TAG, SIDE_CHAT_TAG].some((tag) => text.startsWith(`<${tag}>`));

export interface RewindPoint {
  /** The message rewound to, put back in the new session's input */
  text: string;
  /** The exchanges before it, oldest first: each message and the agent's last answer to it */
  turns: RewindTurn[];
  /** The folder before the message's turn, as a git tree: the first recorded turn change from the message on starts
   * from it. null when no turn changed files since (the folder as it is now is that folder) */
  tree: string | null;
}

/** Each message and the agent's last answer to it, oldest first */
function exchanges(items: readonly TranscriptItem[]): RewindTurn[] {
  const turns: RewindTurn[] = [];
  for (const it of items) {
    if (it.kind === "user" || it.kind === "session_received") {
      turns.push({ user: it.text, agent: "" });
    } else if (it.kind === "agent" && it.text.trim()) {
      if (!turns.length) turns.push({ user: "", agent: "" });
      turns[turns.length - 1].agent = it.text;
    }
  }
  return turns;
}

/** null when `index` is not a message the person sent */
export function rewindPoint(items: readonly TranscriptItem[], index: number): RewindPoint | null {
  const item = items[index];
  if (item?.kind !== "user") return null;
  const turns = exchanges(items.slice(0, index));
  let tree: string | null = null;
  for (const it of items.slice(index + 1)) {
    if (it.kind === "stats" && it.changes) {
      tree = it.changes.before;
      break;
    }
  }
  return { text: item.text, turns, tree };
}

export interface ForkPoint {
  /** The exchanges up to and including the reply, oldest first */
  turns: RewindTurn[];
  /** The folder after the reply's turn, as a git tree: what that turn changed it to, or else the folder the next
   * recorded change started from. null when no turn changed files since (the folder as it is now is that folder) */
  tree: string | null;
}

/** null when `index` is not one of the agent's replies, or its turn has not ended */
export function forkPoint(items: readonly TranscriptItem[], index: number): ForkPoint | null {
  const item = items[index];
  if (item?.kind !== "agent" || !item.text.trim()) return null;
  const turns = exchanges(items.slice(0, index + 1));
  const rest = items.slice(index + 1);
  const end = rest.findIndex((it) => it.kind === "stats");
  if (end < 0) return null;
  let tree: string | null = null;
  for (const [i, it] of rest.slice(end).entries()) {
    if (it.kind !== "stats" || !it.changes) continue;
    tree = i === 0 ? it.changes.after : it.changes.before;
    break;
  }
  return { turns, tree };
}
