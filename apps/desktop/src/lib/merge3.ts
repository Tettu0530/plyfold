// Line-level three-way merge: the text both sides started from, the editor's version and the one on disk (an agent's
// edit). Changes in different places are both taken; changes that touch the same lines differently are a conflict.
import { diffOps } from "./lineDiff";

/** One side's change: base lines [start, end) replaced by `lines` */
interface Hunk {
  start: number;
  end: number;
  lines: string[];
}

/** The changes from `base` to `other`, in order */
function hunksOf(base: readonly string[], other: readonly string[]): Hunk[] {
  const hunks: Hunk[] = [];
  let i = 0;
  let open: Hunk | null = null;
  for (const op of diffOps(base, other)) {
    if (op.k === "ctx") {
      if (open) hunks.push(open);
      open = null;
      i++;
      continue;
    }
    open ??= { start: i, end: i, lines: [] };
    if (op.k === "del") {
      i++;
      open.end = i;
    } else {
      open.lines.push(op.text);
    }
  }
  if (open) hunks.push(open);
  return hunks;
}

/** Base lines [start, end) with one side's hunks (all inside the range) applied */
function applyIn(base: readonly string[], start: number, end: number, hunks: readonly Hunk[]): string[] {
  const out: string[] = [];
  let i = start;
  for (const h of hunks) {
    for (; i < h.start; i++) out.push(base[i]);
    out.push(...h.lines);
    i = h.end;
  }
  for (; i < end; i++) out.push(base[i]);
  return out;
}

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Merge `mine` and `theirs`, both changed from `base`. Null when they change the same lines (or lines right next to
 * each other) in different ways. Lines are split on "\n", so the trailing newline is kept as it is
 */
export function merge3(base: string, mine: string, theirs: string): string | null {
  if (mine === theirs || theirs === base) return mine;
  if (mine === base) return theirs;
  const b = base.split("\n");
  const a = hunksOf(b, mine.split("\n"));
  const t = hunksOf(b, theirs.split("\n"));
  const out: string[] = [];
  let pos = 0;
  let ia = 0;
  let it = 0;
  while (ia < a.length || it < t.length) {
    // The next region: hunks from either side that overlap or touch, gathered until none does
    const first = it >= t.length || (ia < a.length && a[ia].start <= t[it].start) ? a[ia] : t[it];
    let start = first.start;
    let end = first.end;
    const mineIn: Hunk[] = [];
    const theirsIn: Hunk[] = [];
    for (;;) {
      if (ia < a.length && a[ia].start <= end) {
        start = Math.min(start, a[ia].start);
        end = Math.max(end, a[ia].end);
        mineIn.push(a[ia++]);
      } else if (it < t.length && t[it].start <= end) {
        start = Math.min(start, t[it].start);
        end = Math.max(end, t[it].end);
        theirsIn.push(t[it++]);
      } else {
        break;
      }
    }
    for (; pos < start; pos++) out.push(b[pos]);
    if (theirsIn.length === 0) {
      out.push(...applyIn(b, start, end, mineIn));
    } else if (mineIn.length === 0) {
      out.push(...applyIn(b, start, end, theirsIn));
    } else {
      const m = applyIn(b, start, end, mineIn);
      if (!same(m, applyIn(b, start, end, theirsIn))) return null;
      out.push(...m);
    }
    pos = end;
  }
  for (; pos < b.length; pos++) out.push(b[pos]);
  return out.join("\n");
}
