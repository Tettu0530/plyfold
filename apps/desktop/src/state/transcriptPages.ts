// A session's transcript saved as built, so opening it again does not send the whole raw log to the window and
// parse it here. The engine keeps the pages beside the log and hands them back only while the log has not grown.
import type { SlashCommand } from "@/lib/types";
import type { HistorySubagent, Transcript, TranscriptItem } from "./transcript";

/**
 * Bump when the transcript built from a log changes shape or meaning (fromHistory, the item types). The engine also
 * ties saved pages to the app version, so this matters within one version (development builds)
 */
export const TRANSCRIPT_FORMAT = 3;

/** Items per page, ended at the next prompt so a page holds whole turns (later, pages load as the view scrolls) */
const PAGE_ITEMS = 200;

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

/** The pages to save: everything but the items first, then the items in whole turns. JSON text, written now, so
 * later changes to these objects do not reach what is saved */
export function toPages(r: Restored): string[] {
  const { items, ...rest } = r.transcript;
  const meta: Meta = { transcript: rest, subagents: r.subagents, commands: r.commands };
  const pages = [JSON.stringify(meta)];
  let start = 0;
  for (let i = PAGE_ITEMS; i < items.length; i++) {
    if (items[i].kind === "user" && i - start >= PAGE_ITEMS) {
      pages.push(JSON.stringify(items.slice(start, i)));
      start = i;
    }
  }
  if (start < items.length) pages.push(JSON.stringify(items.slice(start)));
  return pages;
}

/** The transcript from saved pages, or null when they are not what toPages wrote */
export function fromPages(pages: unknown): Restored | null {
  if (!Array.isArray(pages) || pages.length === 0) return null;
  const [meta, ...chunks] = pages as [Meta, ...unknown[]];
  if (!meta || typeof meta !== "object" || !meta.transcript || !Array.isArray(meta.subagents) || !Array.isArray(meta.commands)) return null;
  if (!chunks.every(Array.isArray)) return null;
  const items = (chunks as TranscriptItem[][]).flat();
  return { transcript: { ...meta.transcript, items }, subagents: meta.subagents, commands: meta.commands };
}
