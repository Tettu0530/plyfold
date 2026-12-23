// Quoting lines of a file: for a remark to an agent, or into a session's message box.

import { EXCERPT_LIMIT } from "./diffAnnotations";

/** "12" or "12–18" */
export const lineRange = (start: number, end: number) => (start === end ? String(start) : `${start}–${end}`);

/** Lines `start` to `end` (1-based, inclusive) of a file, as quoted in a remark */
export function excerptOf(lines: readonly string[], start: number, end: number): string {
  return lines
    .slice(Math.max(0, start - 1), Math.max(0, end))
    .join("\n")
    .slice(0, EXCERPT_LIMIT);
}

/** A heading line, then the excerpt in a code fence long enough that backticks inside it cannot close it */
export function quoteBlock(heading: string, excerpt: string, lang: string | null): string {
  const longest = Math.max(0, ...(excerpt.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${heading}\n${fence}${lang ?? ""}\n${excerpt}\n${fence}`;
}
