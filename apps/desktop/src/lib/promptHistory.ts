import type { TranscriptItem } from "@/state/transcript";

export type PromptHistoryKind = "user" | "shell";

export interface PromptHistoryState {
  /** Index into the oldest-to-newest history list, or null when not browsing history */
  index: number | null;
  /** Unsent text preserved while browsing history and restored when stepping past the newest entry */
  draft: string;
}

export const INITIAL_HISTORY_STATE: PromptHistoryState = { index: null, draft: "" };

/**
 * Extract sent user prompts or local `!command` runs from a transcript in chronological order
 * (oldest first, newest last), collapsing consecutive duplicates and skipping blank entries.
 */
export function extractPromptHistory(items: readonly TranscriptItem[], kind: PromptHistoryKind, startingPrompt?: TranscriptItem): string[] {
  const out: string[] = [];
  const push = (item: TranscriptItem) => {
    const entry = kind === "shell" ? (item.kind === "shell" ? item.command : null) : item.kind === "user" ? item.text : null;
    if (!entry || !entry.trim()) return;
    if (out[out.length - 1] !== entry) out.push(entry);
  };
  for (const item of items) push(item);
  if (startingPrompt) push(startingPrompt);
  return out;
}

/**
 * Whether pressing ArrowUp / ArrowDown at the current caret position should step through prompt history
 * instead of moving the cursor inside the textarea.
 */
export function canStepPromptHistory(text: string, selectionStart: number, selectionEnd: number, direction: "up" | "down", browsing: boolean): boolean {
  if (selectionStart !== selectionEnd) return false;
  if (direction === "up") {
    if (!browsing) return text.length === 0 || selectionStart === 0;
    return !text.slice(0, selectionStart).includes("\n");
  }
  if (!browsing) return false;
  return !text.slice(selectionEnd).includes("\n");
}

function caretAfterStep(text: string, direction: "up" | "down"): number {
  if (!text.includes("\n")) return text.length;
  return direction === "up" ? 0 : text.length;
}

/** Step one entry older ("up") or newer ("down") through prompt history, returning null if nothing changes */
export function stepPromptHistory(
  history: readonly string[],
  state: PromptHistoryState,
  currentText: string,
  direction: "up" | "down",
): { state: PromptHistoryState; text: string; caret: number } | null {
  if (direction === "up") {
    if (history.length === 0) return null;
    if (state.index === null) {
      const nextIndex = history.length - 1;
      const text = history[nextIndex];
      return { state: { index: nextIndex, draft: currentText }, text, caret: caretAfterStep(text, "up") };
    }
    const clamped = Math.min(state.index, history.length - 1);
    if (clamped <= 0) return null;
    const nextIndex = clamped - 1;
    const text = history[nextIndex];
    return { state: { ...state, index: nextIndex }, text, caret: caretAfterStep(text, "up") };
  }

  if (state.index === null) return null;
  const nextIndex = state.index + 1;
  if (nextIndex >= history.length) {
    return { state: INITIAL_HISTORY_STATE, text: state.draft, caret: state.draft.length };
  }
  const text = history[nextIndex];
  return { state: { ...state, index: nextIndex }, text, caret: caretAfterStep(text, "down") };
}
