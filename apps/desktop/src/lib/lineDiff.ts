// Line diff of two strings (for small inline diffs in conversations; large diffs come from git in the diff screen)
import { t } from "@/i18n";
import type { PatchLine } from "./patch";

/** Above this edit distance Myers trace gets heavy, so fall back to delete-all plus add-all */
const MAX_EDIT_DISTANCE = 2048;

export type Op = { k: "ctx" | "add" | "del"; text: string };

function split(text: string | null): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  // A trailing newline doesn't add a line
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Myers O((N+M)D) shortest edit script on a[pre..pre+n) vs b[pre..pre+m). On ties, deletions come before additions. */
function myersDiff(a: string[], b: string[], pre: number, n: number, m: number): Op[] {
  if (n === 0) {
    const out: Op[] = new Array(m);
    for (let j = 0; j < m; j++) out[j] = { k: "add", text: b[pre + j] };
    return out;
  }
  if (m === 0) {
    const out: Op[] = new Array(n);
    for (let i = 0; i < n; i++) out[i] = { k: "del", text: a[pre + i] };
    return out;
  }

  const maxD = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  // Compact trace: trace[d] stores only the d + 1 diagonals k = -d, -d + 2, ..., d
  const trace: Int32Array[] = [];
  let foundD = -1;

  search: for (let d = 0; d <= maxD; d++) {
    const snap = new Int32Array(d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset];
      } else {
        x = v[k - 1 + offset] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[pre + x] === b[pre + y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      snap[(k + d) >> 1] = x;
      if (x === n && y === m) {
        trace.push(snap);
        foundD = d;
        break search;
      }
    }
    trace.push(snap);
  }

  if (foundD < 0) {
    const out: Op[] = new Array(n + m);
    for (let i = 0; i < n; i++) out[i] = { k: "del", text: a[pre + i] };
    for (let j = 0; j < m; j++) out[n + j] = { k: "add", text: b[pre + j] };
    return out;
  }

  // Backtrack from (n, m) to (0, 0)
  const rev: Op[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d - 1];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prev[(k - 1 + d - 1) >> 1] < prev[(k + 1 + d - 1) >> 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[(prevK + d - 1) >> 1];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      rev.push({ k: "ctx", text: a[pre + x - 1] });
      x--;
      y--;
    }
    if (x > prevX) {
      rev.push({ k: "del", text: a[pre + prevX] });
    } else {
      rev.push({ k: "add", text: b[pre + prevY] });
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    rev.push({ k: "ctx", text: a[pre + x - 1] });
    x--;
    y--;
  }
  rev.reverse();
  return rev;
}

/** The full edit script from `a` to `b` (common lines included as "ctx"). Above MAX_EDIT_DISTANCE, the middle is all removed and re-added */
export function diffOps(a: readonly string[], b: readonly string[]): Op[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const out: Op[] = [];
  for (let i = 0; i < pre; i++) out.push({ k: "ctx", text: a[i] });
  for (const o of myersDiff(a as string[], b as string[], pre, a.length - pre - suf, b.length - pre - suf)) out.push(o);
  for (let i = a.length - suf; i < a.length; i++) out.push({ k: "ctx", text: a[i] });
  return out;
}

/** Line diff. No header lines; unchanged lines keep only `context` lines on each side and the rest collapse into "… N lines" */
export function lineDiff(oldText: string | null, newText: string, context = 3): { lines: PatchLine[]; added: number; removed: number } {
  const a = split(oldText);
  const b = split(newText);
  // Strip common leading and trailing lines first without copying them into ops
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

  const n = a.length - pre - suf;
  const m = b.length - pre - suf;
  const lines: PatchLine[] = [];
  if (n === 0 && m === 0) {
    if (a.length > 0) lines.push({ kind: "note", old: null, new: null, text: t("store.skippedLines", { count: a.length }) });
    return { lines, added: 0, removed: 0 };
  }

  const mid = myersDiff(a, b, pre, n, m);
  const ctx = Math.max(0, context);
  let on = 1;
  let nn = 1;
  let added = 0;
  let removed = 0;

  // Leading unchanged prefix: keep only the last `ctx` lines
  const preSkip = Math.max(0, pre - ctx);
  if (preSkip > 0) {
    lines.push({ kind: "note", old: null, new: null, text: t("store.skippedLines", { count: preSkip }) });
    on += preSkip;
    nn += preSkip;
  }
  for (let i = preSkip; i < pre; i++) {
    lines.push({ kind: "ctx", old: on++, new: nn++, text: a[i] });
  }

  // Middle diff ops: collapse internal unchanged runs longer than 2 * ctx
  let idx = 0;
  while (idx < mid.length) {
    const o = mid[idx];
    if (o.k === "ctx") {
      let end = idx + 1;
      while (end < mid.length && mid[end].k === "ctx") end++;
      const runLen = end - idx;
      if (runLen <= ctx * 2) {
        for (let i = idx; i < end; i++) lines.push({ kind: "ctx", old: on++, new: nn++, text: mid[i].text });
      } else {
        for (let i = idx; i < idx + ctx; i++) lines.push({ kind: "ctx", old: on++, new: nn++, text: mid[i].text });
        const skipped = runLen - ctx * 2;
        lines.push({ kind: "note", old: null, new: null, text: t("store.skippedLines", { count: skipped }) });
        on += skipped;
        nn += skipped;
        for (let i = end - ctx; i < end; i++) lines.push({ kind: "ctx", old: on++, new: nn++, text: mid[i].text });
      }
      idx = end;
      continue;
    }
    if (o.k === "del") {
      lines.push({ kind: "del", old: on++, new: null, text: o.text });
      removed++;
    } else {
      lines.push({ kind: "add", old: null, new: nn++, text: o.text });
      added++;
    }
    idx++;
  }

  // Trailing unchanged suffix: keep only the first `ctx` lines
  const sufStart = a.length - suf;
  const sufKeep = Math.min(suf, ctx);
  for (let i = 0; i < sufKeep; i++) {
    lines.push({ kind: "ctx", old: on++, new: nn++, text: a[sufStart + i] });
  }
  const sufSkip = suf - sufKeep;
  if (sufSkip > 0) {
    lines.push({ kind: "note", old: null, new: null, text: t("store.skippedLines", { count: sufSkip }) });
  }

  return { lines, added, removed };
}
