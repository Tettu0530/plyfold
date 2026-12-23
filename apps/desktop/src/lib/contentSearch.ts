// The file explorer's "Contents" search: matching lines as Rust returns them, grouped by file for the list.
import type { ContentMatch } from "./types";

export interface ContentGroup {
  path: string;
  matches: ContentMatch[];
}

/** Matches grouped by file, keeping their order (Rust sorts them by path, then line) */
export function groupByFile(matches: readonly ContentMatch[]): ContentGroup[] {
  const groups: ContentGroup[] = [];
  for (const m of matches) {
    const last = groups[groups.length - 1];
    if (last?.path === m.path) last.matches.push(m);
    else groups.push({ path: m.path, matches: [m] });
  }
  return groups;
}

/** A line's text split into plain and matched parts. Ranges are UTF-16 offsets; an overlapping range is clipped to where the one before it ends */
export function matchSegments(text: string, ranges: readonly (readonly [number, number])[]): { text: string; hit: boolean }[] {
  const out: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const [s, e] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const start = Math.max(s, at);
    const end = Math.min(e, text.length);
    if (start >= end) continue;
    if (start > at) out.push({ text: text.slice(at, start), hit: false });
    out.push({ text: text.slice(start, end), hit: true });
    at = end;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out;
}
