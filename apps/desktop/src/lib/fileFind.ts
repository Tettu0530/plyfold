// Finding text in an opened file, and drawing the matches over its highlighted lines. Pure, for the file view.

import type { Token } from "./highlight";

/** One match: its line (0-based) and the character range within it */
export interface LineMatch {
  line: number;
  start: number;
  end: number;
}

/** Matches kept at most; a one-letter query in a large file stops here rather than building an endless list */
export const MAX_MATCHES = 10000;

/**
 * Case-insensitive matches in file order. A line whose lower case has a different length (ß, some ligatures) would
 * put the marks on the wrong characters, so it is matched as written instead.
 */
export function findInLines(lines: readonly string[], query: string): LineMatch[] {
  const needle = query.toLowerCase();
  const matches: LineMatch[] = [];
  if (!needle) return matches;
  for (let line = 0; line < lines.length && matches.length < MAX_MATCHES; line++) {
    const text = lines[line];
    const folded = text.toLowerCase();
    const foldable = folded.length === text.length;
    const hay = foldable ? folded : text;
    const want = foldable ? needle : query;
    let at = hay.indexOf(want);
    while (at >= 0 && matches.length < MAX_MATCHES) {
      matches.push({ line, start: at, end: at + want.length });
      at = hay.indexOf(want, at + Math.max(want.length, 1));
    }
  }
  return matches;
}

/** The match at or after line `from`, so the bar opens on what is in view. 0 when none comes after */
export function firstMatchFrom(matches: readonly LineMatch[], from: number): number {
  let lo = 0;
  let hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (matches[mid].line < from) lo = mid + 1;
    else hi = mid;
  }
  return lo < matches.length ? lo : 0;
}

/** A piece of a line: its text, its colour, and whether a match covers it ("current" is the one the bar is on) */
export interface Segment {
  content: string;
  color?: string;
  mark?: "hit" | "current";
}

export interface Mark {
  start: number;
  end: number;
  current: boolean;
}

/**
 * Cut a line into pieces where its tokens and its marks begin and end. Without tokens (not highlighted yet, or no
 * grammar) the line is one plain token.
 */
export function segmentLine(text: string, tokens: readonly Token[] | undefined, marks: readonly Mark[]): Segment[] {
  const base: readonly Token[] = tokens && tokens.length > 0 ? tokens : [{ content: text }];
  if (marks.length === 0) return base.map((t) => (t.color ? { content: t.content, color: t.color } : { content: t.content }));
  const out: Segment[] = [];
  let offset = 0;
  let m = 0;
  for (const token of base) {
    const end = offset + token.content.length;
    let at = offset;
    while (at < end) {
      while (m < marks.length && marks[m].end <= at) m++;
      const mark = m < marks.length && marks[m].start <= at ? marks[m] : undefined;
      const stop = mark ? Math.min(mark.end, end) : Math.min(m < marks.length ? marks[m].start : end, end);
      const piece: Segment = { content: token.content.slice(at - offset, stop - offset) };
      if (token.color) piece.color = token.color;
      if (mark) piece.mark = mark.current ? "current" : "hit";
      out.push(piece);
      at = stop;
    }
    offset = end;
  }
  return out;
}
