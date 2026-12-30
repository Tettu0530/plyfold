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
  /** The branch's PR as last looked up: null for none, absent until looked up. One that was known stays when a later lookup fails */
  pr?: PullRequest | null;
  /** Why the last lookup got no answer */
  prError?: string;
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
    return { [id]: { ...entry, pr, prError: undefined, prBranch: branch, prVersion: version, prAt: Date.now() } };
  });
}

/** What is known of a branch's PR after a lookup that got no answer: the PR seen before, but not that there was none */
export const stillKnown = (before: { branch?: string; pr?: PullRequest | null } | null | undefined, branch: string) =>
  before?.branch === branch ? (before.pr ?? undefined) : undefined;

export function notePrFailed(id: string, branch: string, error: string, version: number) {
  useGitStatus.setState((s) => {
    const entry = s[id];
    if (!entry) return {};
    const pr = stillKnown({ branch: entry.prBranch, pr: entry.pr }, branch);
    return { [id]: { ...entry, pr, prError: error, prBranch: branch, prVersion: version, prAt: Date.now() } };
  });
}

/** Another PR was linked to the session, or none any more: what was looked up is not its PR */
export function forgetPr(id: string) {
  useGitStatus.setState((s) => (s[id] ? { [id]: { ...s[id], pr: undefined, prError: undefined, prBranch: undefined, prAt: undefined } } : {}));
}

/** Look a PR up again after a lookup that failed, however recent */
export function retryPullRequest(id: string, version: number) {
  useGitStatus.setState((s) => (s[id] ? { [id]: { ...s[id], prError: undefined, prAt: undefined } } : {}));
  requestGitStatus(id, version);
}

/** The PR of a session's branch: null for none, undefined while that is not known (`error`: why it could not be asked) */
export function knownPr(entry: GitStatusEntry | undefined, branch: string | null): { pr: PullRequest | null | undefined; error?: string } {
  if (!entry) return { pr: undefined };
  // A linked PR of another branch is not where this one's work goes
  if (entry.prBranch === branch) return { pr: entry.pr?.other_branch ? null : entry.pr, error: entry.prError };
  // Never pushed, or another branch checked out (creating a PR is refused then)
  return { pr: entry.info.branch !== branch || !pushed(entry.info) ? null : undefined };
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

export const pushed = ({ branch, remote_url, upstream, upstream_gone }: GitInfo) => !!branch && !!remote_url && (!!upstream || !!upstream_gone);

/** Whether the branch's PR should be looked up (again): it was pushed or has one linked, and the last lookup is old or for
 * another branch */
export function wantsPr(entry: GitStatusEntry, version: number, now = Date.now(), linked = false): boolean {
  if (!pushed(entry.info) && !(linked && entry.info.branch)) return false;
  if (entry.prBranch !== entry.info.branch || entry.prAt === undefined) return true;
  return entry.prVersion !== version || now - entry.prAt >= PR_FRESH_MS;
}

const queue: { id: string; version: number; linked: boolean }[] = [];
const running = new Set<string>();

/** Read a session's Git state for the sidebar unless a fresh one is at hand (or a read is already on its way) */
export function requestGitStatus(id: string, version: number, linked = false) {
  if (running.has(id) || queue.some((q) => q.id === id)) return;
  const entry = useGitStatus.getState()[id];
  if (isFresh(entry, version) && !wantsPr(entry, version, Date.now(), linked)) return;
  queue.push({ id, version, linked });
  pump();
}

function pump() {
  while (running.size < PARALLEL && queue.length > 0) {
    const next = queue.shift()!;
    running.add(next.id);
    void read(next.id, next.version, next.linked).finally(() => {
      running.delete(next.id);
      pump();
    });
  }
}

async function read(id: string, version: number, linked: boolean) {
  try {
    let entry = useGitStatus.getState()[id];
    if (!isFresh(entry, version)) {
      // The same key as the pane's read, so one running at the same time is shared
      noteGitInfo(id, await api.gitInfo(id, false, String(version)), version);
      entry = useGitStatus.getState()[id];
    }
    if (entry && wantsPr(entry, version, Date.now(), linked)) {
      const branch = entry.info.branch!;
      await api.pullRequest(id).then(
        (pr) => notePullRequest(id, branch, pr, version),
        (e) => notePrFailed(id, branch, String(e), version),
      );
    }
  } catch {
    // No icon this time; the next focus or change asks again
  }
}
