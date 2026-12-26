// A session's transcript saved as built, so opening it again does not send the whole raw log to the window and
// parse it here. The engine keeps the pages beside the log and hands them back only while the log has not grown.
import type { SlashCommand } from "@/lib/types";
import type { HistorySubagent, Transcript, TranscriptItem } from "./transcript";

/**
 * Bump when the transcript built from a log changes shape or meaning (fromHistory, the item types). The engine also
 * ties saved pages to the app version, so this matters within one version (development builds)
 */
export const TRANSCRIPT_FORMAT = 4;

/** Items per page, ended at the next prompt so a page holds whole turns (later, pages load as the view scrolls) */
const PAGE_ITEMS = 200;
/** Hard cap for a single giant turn with no user prompts, so one page never exceeds the chunked IPC budget */
const MAX_PAGE_ITEMS = 1000;

export interface Restored {
  transcript: Transcript;
  subagents: HistorySubagent[];
  commands: SlashCommand[];
}

interface Meta {
  transcript: Omit<Transcript, "items">;
  subagents: HistorySubagent[];
  commands: SlashCommand[];
}

function isMeta(value: unknown): value is Meta {
  if (!value || typeof value !== "object") return false;
  const meta = value as Partial<Meta>;
  return !!meta.transcript && typeof meta.transcript === "object" && Array.isArray(meta.subagents) && Array.isArray(meta.commands);
}

/** The pages to save: everything but the items first, then the items in whole turns (capped for giant single turns).
 * JSON text, written now, so later changes to these objects do not reach what is saved */
export function toPages(r: Restored): string[] {
  const { items, ...rest } = r.transcript;
  const meta: Meta = { transcript: rest, subagents: r.subagents, commands: r.commands };
  const pages = [JSON.stringify(meta)];
  let start = 0;
  for (let i = PAGE_ITEMS; i < items.length; i++) {
    const span = i - start;
    if ((items[i].kind === "user" && span >= PAGE_ITEMS) || span >= MAX_PAGE_ITEMS) {
      pages.push(JSON.stringify(items.slice(start, i)));
      start = i;
    }
  }
  if (start < items.length) pages.push(JSON.stringify(items.slice(start)));
  return pages;
}

export interface PageReader {
  /** Append one IPC chunk of saved pages; returns false when the chunk is malformed */
  add(pages: unknown): boolean;
  finish(): Restored | null;
}

/** Incrementally assemble a saved transcript from chunked page reads without holding every raw chunk at once */
export function pageReader(): PageReader {
  let meta: Meta | null = null;
  const items: TranscriptItem[] = [];
  return {
    add(pages: unknown): boolean {
      if (!Array.isArray(pages) || pages.length === 0) return false;
      let start = 0;
      if (meta === null) {
        if (!isMeta(pages[0])) return false;
        meta = pages[0];
        start = 1;
      }
      for (let i = start; i < pages.length; i++) {
        const chunk = pages[i];
        if (!Array.isArray(chunk)) return false;
        for (let j = 0; j < chunk.length; j++) items.push(chunk[j] as TranscriptItem);
      }
      return true;
    },
    finish(): Restored | null {
      if (!meta) return null;
      return { transcript: { ...meta.transcript, items }, subagents: meta.subagents, commands: meta.commands };
    },
  };
}

/** The transcript from saved pages, or null when they are not what toPages wrote */
export function fromPages(pages: unknown): Restored | null {
  const reader = pageReader();
  return reader.add(pages) ? reader.finish() : null;
}
