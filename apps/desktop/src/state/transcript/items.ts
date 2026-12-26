// Reading ACP updates, and adding to the list of items

import type { AcpUpdate } from "@/lib/types";
import type { TranscriptItem } from "./types";

// While replaying a log, the item array belongs to this reconstruction alone. Live updates still copy it
// so the UI can detect changes by reference and keep earlier snapshots intact.
export function appendItem(items: TranscriptItem[], item: TranscriptItem, replay = false): TranscriptItem[] {
  if (!replay) return [...items, item];
  items.push(item);
  return items;
}

export function replaceItem(items: TranscriptItem[], index: number, item: TranscriptItem, replay: boolean): TranscriptItem[] {
  const next = replay ? items : items.slice();
  next[index] = item;
  return next;
}

export function text(update: AcpUpdate): string {
  const c = update.content as { type?: string; text?: string } | undefined;
  return c && c.type === "text" && typeof c.text === "string" ? c.text : "";
}

/** Extract text from a session_message / session_message_chunk (content can be a single block or an array of blocks). */
export function sessionMessageText(update: AcpUpdate): string {
  const c = update.content;
  if (Array.isArray(c)) {
    return c
      .map((b) => {
        if (!b || typeof b !== "object") return "";
        const blk = b as { type?: unknown; text?: unknown };
        return (blk.type === undefined || blk.type === "text") && typeof blk.text === "string" ? blk.text : "";
      })
      .join("");
  }
  return text(update);
}

/** Merge consecutive text chunks of the same kind */
export function appendText(items: TranscriptItem[], kind: "user" | "agent" | "thought", t: string, replay: boolean): TranscriptItem[] {
  if (!t) return items;
  const index = lastConversationItemIndex(items);
  const last = items[index];
  if (last?.kind === kind) return replaceItem(items, index, { kind, text: last.text + t }, replay);
  return appendItem(items, { kind, text: t }, replay);
}

/**
 * The main agent of this turn is only waiting for its subagents: one of them is still active, the main agent runs no
 * tool of its own, and it has not written anything since. The turn is still open, but nothing is happening in it.
 * `quiet`: the main agent's message has ended and it has sent nothing since, so text it wrote after starting a subagent
 * no longer counts as work (it often says what it is waiting for, then stops)
 */
export function waitingOnSubagents(items: TranscriptItem[], quiet = false): boolean {
  let active = false;
  for (let i = items.length - 1; i >= 0 && items[i].kind !== "user" && items[i].kind !== "session_received"; i--) {
    const it = items[i];
    if (it.kind === "tool" && (it.status === "pending" || it.status === "in_progress")) return false;
    // Text after the last subagent card: the main agent is at work again
    if (!active && !quiet && (it.kind === "agent" || it.kind === "thought")) return false;
    if (it.kind === "subagent" && (it.state === "running" || it.state === "waiting" || it.state === "requires_action")) active = true;
  }
  return active;
}

/** Background results can arrive between chunks of a single answer. Keep that answer together. */
export function lastConversationItemIndex(items: TranscriptItem[]): number {
  let index = items.length - 1;
  while (items[index]?.kind === "background_result") index -= 1;
  return index;
}

export const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
