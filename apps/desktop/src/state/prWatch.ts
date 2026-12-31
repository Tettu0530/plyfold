// Watches the pull requests of the sessions that are open in a tab, and tells the person when their checks end or a review
// arrives. It only reads, one PR at a time, and less and less often while nothing changes. A PR that was merged or closed
// is left alone, and so is every PR while gh is missing or signed out.
//
// What is new is found in the shared Git state (gitStatus.ts), so a look by the Git pane or the sidebar counts as well
import { t } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { notify } from "@/lib/notify";
import { type PrSeen, prNews, prNewsText, seenOf, worstCheck } from "@/lib/prNews";
import type { PullRequest } from "@/lib/types";
import { noteGitInfo, notePrFailed, notePullRequest, pushed, useGitStatus, wantsPr } from "./gitStatus";
import { gitPaneOf } from "./paneIds";
import { shownTabs, tabOwner } from "./sessionLayouts";
import { storeApi } from "./store/access";
import type { State } from "./store/types";
import { openTabs, visibleSessions } from "./store/tabs";

const MINUTE = 60_000;
export const SOONEST = MINUTE;
/** While checks run, their end is not far */
export const LATEST_PENDING = 3 * MINUTE;
export const LATEST = 15 * MINUTE;
/** After the start or after a tab opens, once the app has settled */
const FIRST = 15_000;

/** How long to wait after a look: from the start again after a change, else twice as long as before, up to a limit */
export function nextWait(wait: number, changed: boolean, pending: boolean): number {
  return changed ? SOONEST : Math.min(wait * 2, pending ? LATEST_PENDING : LATEST);
}

interface Plan {
  /** When to look next; null once its PR was merged or closed */
  due: number | null;
  wait: number;
  /** The link the plan was made with: another PR starts over */
  linked: string | null;
}

const plans = new Map<string, Plan>();
const seen = new Map<string, PrSeen>();

type Tabs = Pick<State, "layout" | "panes" | "paneTabs" | "viewTabs" | "records">;

/** The sessions with a tab open in any view, that work in a repository */
export function watchedSessions(s: Tabs): string[] {
  const tabs = [...openTabs(s), ...s.viewTabs.flatMap((v) => (v.view ? shownTabs(v.view) : []))];
  const owners = new Set(tabs.map((id) => tabOwner(id)));
  return [...owners].filter((id): id is string => {
    const r = id ? s.records[id] : undefined;
    return !!r && !r.chat && !r.side_of && !r.trashed_at && !!r.repo_path;
  });
}

/** Someone looked at a session's PR: say what is new, and look again soon while something moves */
export function observePr(id: string, pr: PullRequest, now = Date.now()) {
  // The sidebar looks at more PRs than those of the sessions that are open
  const plan = plans.get(id);
  if (!plan) return;
  const before = seen.get(id);
  const news = prNews(before, pr);
  const looked = seenOf(pr);
  seen.set(id, looked);
  if (pr.state !== "OPEN") plan.due = null;
  else if (JSON.stringify(before) !== JSON.stringify(looked) || plan.due === null) Object.assign(plan, { due: now + SOONEST, wait: SOONEST });
  const s = storeApi.getState();
  const record = s.records[id];
  if (!record) return;
  const onScreen = visibleSessions(s);
  const watching = (onScreen.includes(gitPaneOf(id)) || (onScreen.includes(id) && s.sidePanels[id]?.tab === "git")) && document.hasFocus();
  for (const item of news) {
    if (!watching) s.notePr({ sessionId: id, number: pr.number, title: pr.title, news: item, at: now });
    // Only what went well and asks for nothing comes without a sound
    const quiet = item.about === "checks" ? item.passed : item.state === "APPROVED";
    if (s.settings.notify_pr !== false) notify({ title: record.title, body: prNewsText(t, pr.number, item), session: id, quiet });
  }
}

/** One look at a session's PR. False when there is nothing to ask GitHub about, or nothing to ask it with */
export async function lookAtPr(id: string): Promise<boolean> {
  const { diffVersion, records } = storeApi.getState();
  const linked = !!records[id]?.linked_pr;
  const info = await api.gitInfo(id, false, String(diffVersion));
  noteGitInfo(id, info, diffVersion);
  const branch = info.branch;
  if (!branch || !info.remote_url || !(linked || pushed(info))) return false;
  if (!wantsPr(useGitStatus.getState()[id], diffVersion, Date.now(), linked)) return true;
  // Read from this computer alone: without a sign-in GitHub is not asked
  if ((await api.ghStatus(id)).state !== "ready") return false;
  try {
    notePullRequest(id, branch, await api.pullRequest(id), diffVersion);
    return true;
  } catch (e) {
    notePrFailed(id, branch, String(e), diffVersion);
    return false;
  }
}

/** Look at the PRs whose time has come, and say when the next one's does (null: none is watched) */
export async function watchRound(now = Date.now()): Promise<number | null> {
  const s = storeApi.getState();
  const ids = watchedSessions(s);
  for (const id of plans.keys())
    if (!ids.includes(id)) {
      plans.delete(id);
      seen.delete(id);
    }
  for (const id of ids) {
    const linked = s.records[id]?.linked_pr ?? null;
    if (plans.get(id)?.linked !== linked) plans.set(id, { due: now + FIRST, wait: SOONEST, linked });
  }
  for (const [id, plan] of plans) {
    if (plan.due === null || plan.due > now) continue;
    const before = JSON.stringify(seen.get(id));
    const asked = await lookAtPr(id).catch(() => false);
    // Merged or closed, as observePr heard while it was read
    if (plan.due === null) continue;
    const pr = useGitStatus.getState()[id]?.pr;
    plan.wait = nextWait(plan.wait, asked && JSON.stringify(seen.get(id)) !== before, asked && !!pr && worstCheck(pr) === "pending");
    plan.due = now + plan.wait;
  }
  const dues = [...plans.values()].flatMap((p) => p.due ?? []);
  return dues.length ? Math.min(...dues) : null;
}

let started = false;

/** Start watching (once per window) */
export function watchPrs() {
  if (!inTauri || started) return;
  started = true;
  followLooks();
  const round = async () => {
    const next = await watchRound().catch(() => null);
    // At least this often, for a tab that has opened since
    const wait = Math.min(MINUTE / 2, Math.max(1000, (next ?? Infinity) - Date.now()));
    setTimeout(() => void round(), wait);
  };
  void round();
}

/** Hear of every look at a PR, whoever made it */
export function followLooks(): () => void {
  return useGitStatus.subscribe((now, before) => {
    for (const [id, entry] of Object.entries(now)) if (entry.pr && entry.pr !== before[id]?.pr) observePr(id, entry.pr);
  });
}

/** For tests */
export function resetWatch() {
  plans.clear();
  seen.clear();
}
