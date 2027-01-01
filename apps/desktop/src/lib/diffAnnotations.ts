import type { PatchLine } from "./patch";

export type DiffSide = "old" | "new";

export interface DiffAnchor {
  revision: string;
  path: string;
  side: DiffSide;
  start: number;
  end: number;
  excerpt: string;
}

export interface DiffComment extends DiffAnchor {
  id: string;
  text: string;
  sent: boolean;
}

export function diffAnchor(lines: PatchLine[], revision: string, path: string, side: DiffSide, number: number, origin: number): DiffAnchor {
  const target = lines.findIndex((line) => line[side] === number);
  if (target < 0) {
    return { revision, path, side, start: number, end: number, excerpt: "" };
  }
  const first = lines.findIndex((line) => line[side] === origin);
  const span = first >= 0 ? lines.slice(Math.min(first, target), Math.max(first, target) + 1) : [];
  // A range can only refer to lines visible together on one side of a hunk.
  const sameHunk = first >= 0 && !span.some((line) => line.kind === "hunk");
  const start = sameHunk ? Math.min(number, origin) : number;
  const end = sameHunk ? Math.max(number, origin) : number;
  const excerpt = (sameHunk ? span : [lines[target]])
    .filter((line) => line[side] !== null)
    .map((line) => line.text)
    .join("\n")
    .slice(0, EXCERPT_LIMIT);
  return { revision, path, side, start, end, excerpt };
}

/** Lines quoted in a remark at most, by characters, so a large selection does not flood the prompt */
export const EXCERPT_LIMIT = 2000;

/**
 * One finding as the agent reads it: where, the quoted lines (indented, so they read as code), then the remark.
 * Diff comments and remarks made from a file share this shape.
 */
export function formatFinding(location: string, excerpt: string, remark: string): string {
  return [
    location,
    excerpt
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n"),
    remark,
  ].join("\n\n");
}

export function commentKey(id: string) {
  return `plyfold.diffComments.${id}`;
}

export function readDiffComments(id: string): DiffComment[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(commentKey(id)) ?? "[]");
    if (Array.isArray(saved)) return saved;
  } catch {
    /* The diff remains readable without local storage. */
  }
  return [];
}

/**
 * The revision of a diff that has no snapshot from the engine (any session outside a comparison): what is shown, and a
 * hash of its patch. Comments written on it are sent only while the same diff is still there
 */
export function diffRevision(scope: string, patch: string): string {
  // FNV-1a over UTF-16 code units: only needs to tell two patches apart, not to be secure
  let h = 0x811c9dc5;
  for (let i = 0; i < patch.length; i++) {
    h ^= patch.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${scope}:${patch.length}:${(h >>> 0).toString(16).padStart(8, "0")}`;
}
