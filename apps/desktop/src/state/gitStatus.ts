// The Git state of each session's branch as last read, shared between the Git pane (which reads it while open) and the
// sidebar (which shows an icon from it). The sidebar only asks for a read when the pane has not made one for the same
// change generation lately, so it never reads more often than the pane does
import { create } from "zustand";

import { api } from "@/lib/api";
import type { GitInfo, PullRequest } from "@/lib/types";

export interface GitStatusEntry {
  info: GitInfo;
  /** The change generation (the store's diffVersion) the read was made in */
  version: number;
  at: number;
  /** The branch's PR as last looked up: null for none, absent until looked up */
  pr?: PullRequest | null;
  /** The branch that lookup was for (a renamed branch has another PR) */
  prBranch?: string;
  prVersion?: number;
  prAt?: number;
}

export const useGitStatus = create<Record<string, GitStatusEntry>>(() => ({}));

/** A read in the same generation younger than this is reused by the sidebar */
export const INFO_FRESH_MS = 30_000;
/** PR lookups go to the host (gh), so the sidebar reuses one for longer */
export const PR_FRESH_MS = 60_000;
/** Reads the sidebar runs at once, so a long list does not start a git process per row together */
const PARALLEL = 2;

export function noteGitInfo(id: string, info: GitInfo, version: number) {
  useGitStatus.setState((s) => ({ [id]: { ...s[id], info, version, at: Date.now() } }));
}

export function notePullRequest(id: string, branch: string, pr: PullRequest | null, version: number) {
  useGitStatus.setState((s) => {
    const entry = s[id];
    if (!entry) return {};
    return { [id]: { ...entry, pr, prBranch: branch, prVersion: version, prAt: Date.now() } };
  });
}

export function forgetGitStatus(id: string) {
  useGitStatus.setState((s) => {
    if (!(id in s)) return s;
    const next = { ...s };
    delete next[id];
    return next;
  }, true);
}

/** Whether an entry still answers for this generation */
export function isFresh(entry: GitStatusEntry | undefined, version: number, now = Date.now()): boolean {
  return !!entry && entry.version === version && now - entry.at < INFO_FRESH_MS;
}

/** Whether the branch's PR should be looked up (again): it was pushed, and the last lookup is old or for another branch */
export function wantsPr(entry: GitStatusEntry, version: number, now = Date.now()): boolean {
  const { branch, remote_url, upstream, upstream_gone } = entry.info;
  if (!branch || !remote_url || (!upstream && !upstream_gone)) return false;
  if (entry.prBranch !== branch || entry.prAt === undefined) return true;
  return entry.prVersion !== version || now - entry.prAt >= PR_FRESH_MS;
}

const queue: { id: string; version: number }[] = [];
const running = new Set<string>();

/** Read a session's Git state for the sidebar unless a fresh one is at hand (or a read is already on its way) */
export function requestGitStatus(id: string, version: number) {
  if (running.has(id) || queue.some((q) => q.id === id)) return;
  const entry = useGitStatus.getState()[id];
  if (isFresh(entry, version) && !wantsPr(entry, version)) return;
  queue.push({ id, version });
  pump();
}

function pump() {
  while (running.size < PARALLEL && queue.length > 0) {
    const next = queue.shift()!;
    running.add(next.id);
    void read(next.id, next.version).finally(() => {
      running.delete(next.id);
      pump();
    });
  }
}

async function read(id: string, version: number) {
  try {
    let entry = useGitStatus.getState()[id];
    if (!isFresh(entry, version)) {
      // The same key as the pane's read, so one running at the same time is shared
      noteGitInfo(id, await api.gitInfo(id, false, String(version)), version);
      entry = useGitStatus.getState()[id];
    }
    if (entry && wantsPr(entry, version)) {
      const branch = entry.info.branch!;
      notePullRequest(id, branch, await api.pullRequest(id), version);
    }
  } catch {
    // No icon this time; the next focus or change asks again
  }
}
