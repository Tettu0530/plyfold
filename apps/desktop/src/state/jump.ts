// What the jump palette (⌘K) finds besides messages and commands: sessions by title, repository or branch,
// comparisons, and files opened lately. Pure functions only

import type { SessionRecord } from "@/lib/types";
import type { RecentFile } from "./recentFiles";

const has = (text: string | null | undefined, needle: string) => !!text && text.toLowerCase().includes(needle);

/** A session matches on its title, profile, repository (its shown name or path) or branch. An empty query matches all */
export function sessionMatches(r: SessionRecord, query: string, repoLabel?: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return has(r.title, needle) || has(r.profile, needle) || has(repoLabel, needle) || has(r.repo_path, needle) || has(r.branch, needle);
}

export interface ComparisonEntry {
  group: string;
  /** The title of the first session started for it (they share one prompt) */
  title: string;
  /** Its sessions, first started first */
  sessions: SessionRecord[];
  updatedAt: number;
}

/** Sessions started together to compare, by run group (two or more listed sessions), latest activity first */
export function comparisonsOf(records: readonly SessionRecord[]): ComparisonEntry[] {
  const groups = new Map<string, SessionRecord[]>();
  for (const r of records) {
    if (!r.run_group || r.side_of || r.trashed_at) continue;
    const list = groups.get(r.run_group);
    if (list) list.push(r);
    else groups.set(r.run_group, [r]);
  }
  const out: ComparisonEntry[] = [];
  for (const [group, sessions] of groups) {
    if (sessions.length < 2) continue;
    sessions.sort((a, b) => a.created_at - b.created_at);
    out.push({ group, title: sessions[0].title, sessions, updatedAt: Math.max(...sessions.map((s) => s.updated_at)) });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** A comparison matches on any of its sessions */
export function comparisonMatches(c: ComparisonEntry, query: string, repoLabel?: (r: SessionRecord) => string): boolean {
  return c.sessions.some((r) => sessionMatches(r, query, repoLabel?.(r)));
}

/** A recent file matches on its path */
export function fileMatches(f: RecentFile, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || f.path.toLowerCase().includes(needle);
}
