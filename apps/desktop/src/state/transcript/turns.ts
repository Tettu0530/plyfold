// Turns: their prompts, ends and changes, and what the app adds beside them (notices, shell runs)

import { type AttachmentPreview, previewsOfPrompt } from "@/lib/attachments";
import { mailboxPrompt, profilePrompt } from "@/lib/sessionAddress";
import type { NoticeLevel, TurnStats } from "@/lib/types";
import type { ShellRun, Transcript, TranscriptItem, TurnChanges } from "./types";
import { appendItem } from "./items";
import { isPlyfoldBlock } from "../rewind";
import { cancelPendingQuestions } from "./questions";

/** The log item for a user prompt (a message from another session becomes a received message) */
export function promptItem(prompt: string, attachments: AttachmentPreview[], at: number | null): TranscriptItem {
  const message = mailboxPrompt(prompt);
  if (message && message.kind !== "handoff") {
    return { kind: "session_received", sender: message.peer, reply: message.kind === "reply", text: message.text, at };
  }
  const task = message ? null : profilePrompt(prompt);
  return {
    kind: "user",
    text: message?.text ?? task?.text ?? prompt,
    ...(message ? { recipient: message.peer } : {}),
    ...(task ? { profiles: task.profiles } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(at ? { at } : {}),
  };
}

function addUserPrompt(t: Transcript, prompt: string, attachments: AttachmentPreview[], at: number | null, replay = false): Transcript {
  return { ...t, items: appendItem(t.items, promptItem(prompt, attachments, at), replay) };
}

/** `event`: the log event the prompt is in, when rebuilding from the log (its images are then referred to, not copied) */
export function addPromptBlocks(t: Transcript, prompt: unknown, at: number | null, replay: boolean, event?: number, session?: string): Transcript {
  const blocks = Array.isArray(prompt) ? (prompt as { type?: string; text?: string }[]) : [];
  // A rewound session's first prompt carries the conversation before it in a block of its own, as a side chat's do a note: not shown
  const text = blocks.map((b) => (b.type === undefined || b.type === "text" ? (isPlyfoldBlock(b.text ?? "") ? "" : (b.text ?? "")) : "")).join("");
  return addUserPrompt(t, text, previewsOfPrompt(blocks, event, session), at, replay);
}

export function beginTurn(t: Transcript, prompt: string, attachments: AttachmentPreview[] = [], at: number | null = Date.now()): Transcript {
  return addUserPrompt({ ...t, inTurn: true }, prompt, attachments, at);
}

export function parseTurnChanges(v: unknown): TurnChanges | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const id = (x: unknown) => typeof x === "string" && /^[0-9a-f]{40,64}$/.test(x);
  if (!id(o.before) || !id(o.after) || typeof o.files !== "number" || o.files <= 0) return null;
  return { before: o.before as string, after: o.after as string, files: o.files, added: Number(o.added) || 0, removed: Number(o.removed) || 0 };
}

/** Put a turn's changes on its stats row (the last one: the note comes right after the turn ends) */
export function attachTurnChanges(t: Transcript, changes: TurnChanges, replay = false): Transcript {
  for (let i = t.items.length - 1; i >= 0; i--) {
    const it = t.items[i];
    if (it.kind === "user" || it.kind === "session_received") break;
    if (it.kind === "stats") {
      const next = { ...it, changes };
      if (replay) {
        t.items[i] = next;
        return t;
      }
      const items = t.items.slice();
      items[i] = next;
      return { ...t, items };
    }
  }
  return t;
}

export function endTurn(
  t: Transcript,
  stats: TurnStats | null,
  stopReason: string | null,
  error: string | null,
  endedAt: number | null = Date.now(),
): Transcript {
  return finishTurn(t, stats, stopReason, error, endedAt, false);
}

export function finishTurn(
  t: Transcript,
  stats: TurnStats | null,
  stopReason: string | null,
  error: string | null,
  endedAt: number | null,
  replay: boolean,
): Transcript {
  const closed = cancelPendingQuestions(t, replay);
  return { ...closed, inTurn: false, items: appendItem(closed.items, { kind: "stats", stats, stopReason, error, endedAt }, replay) };
}

export function addNotice(t: Transcript, message: string, level: NoticeLevel = "info"): Transcript {
  return { ...t, items: appendItem(t.items, noticeItem(message, level)) };
}

export function noticeItem(message: string, level: NoticeLevel): TranscriptItem {
  return level === "info" ? { kind: "notice", text: message } : { kind: "notice", text: message, level };
}

export function addShell(t: Transcript, run: number, command: string): Transcript {
  return { ...t, items: [...t.items, { kind: "shell", run, command, output: "", status: "running", code: null, truncated: false }] };
}

/** Change one shell run (output arriving, or its end) */
export function updateShell(t: Transcript, run: number, change: (s: ShellRun) => ShellRun): Transcript {
  let at = -1;
  for (let i = t.items.length - 1; i >= 0; i--) {
    const it = t.items[i];
    if (it.kind === "shell" && it.run === run) {
      at = i;
      break;
    }
  }
  if (at < 0) return t;
  const items = [...t.items];
  items[at] = change(items[at] as ShellRun);
  return { ...t, items };
}
