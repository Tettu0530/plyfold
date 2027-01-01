// How the sidebar lists sessions: a pinned section on top (across repositories), then one group per repository.
// Pure functions, so the order can be tested without the UI.
import type { SessionRecord } from "@/lib/types";
import { shownTabs, tabOwner, type SessionLayout } from "./sessionLayouts";

/** Group key for everyday conversations (no repository path can contain a NUL) */
export const CHAT_GROUP = "\0chat";
/** Zone name of the pinned section (group zones are `group:<key>`) */
export const PINNED_ZONE = "pinned";

/** What the order needs to know of a session: the phone's page (src/remote) has only some of it */
type Placed = Pick<SessionRecord, "chat" | "repo_path" | "pinned_at" | "sort_rank" | "updated_at">;

type SidebarSort = "recent" | "manual";

export const groupKeyOf = (r: Placed) => (r.chat ? CHAT_GROUP : (r.repo_path ?? ""));
export const zoneOfGroup = (key: string) => `group:${key}`;

/** Smaller ranks first; sessions without a rank come after those with one */
const byRank = (a: Placed, b: Placed) => {
  if (a.sort_rank != null && b.sort_rank != null) return a.sort_rank - b.sort_rank;
  return (a.sort_rank == null ? 1 : 0) - (b.sort_rank == null ? 1 : 0);
};
const byRecent = (a: Placed, b: Placed) => b.updated_at - a.updated_at;

/** The pinned sessions in the order they were placed (the most recent pin first among those never placed) */
export function pinnedOf<R extends Placed>(records: R[]): R[] {
  return records.filter((r) => r.pinned_at != null).sort((a, b) => byRank(a, b) || (b.pinned_at ?? 0) - (a.pinned_at ?? 0));
}

/**
 * The unpinned sessions by group. Within a group, "recent" puts the latest activity first. "manual" puts the sessions
 * never placed by hand first (a new session shows at the top), then the placed ones in their order.
 */
export function groupsOf<R extends Placed>(records: R[], sort: SidebarSort, savedOrder: string[] = []): [string, R[]][] {
  const byGroup = new Map<string, R[]>();
  const unpinned = records.filter((r) => r.pinned_at == null).sort(byRecent);
  for (const r of unpinned) {
    const key = groupKeyOf(r);
    let bucket = byGroup.get(key);
    if (!bucket) {
      bucket = [];
      byGroup.set(key, bucket);
    }
    bucket.push(r);
  }
  if (sort === "manual") {
    for (const list of byGroup.values()) {
      // Array sort is stable: the unplaced keep their recent order
      list.sort((a, b) => (a.sort_rank == null ? 0 : 1) - (b.sort_rank == null ? 0 : 1) || byRank(a, b));
    }
  }
  return orderGroups([...byGroup.keys()], savedOrder).map((key) => [key, byGroup.get(key)!]);
}

/** Groups the user placed come first in that order; the rest follow in the order given (latest activity first) */
export function orderGroups(keys: string[], saved: string[]): string[] {
  const present = new Set(keys);
  const placed: string[] = [];
  const seen = new Set<string>();
  for (const k of saved) {
    if (present.has(k) && !seen.has(k)) {
      seen.add(k);
      placed.push(k);
    }
  }
  for (const k of keys) {
    if (!seen.has(k)) placed.push(k);
  }
  return placed;
}

/** One session's new state after a drop */
interface Arrangement {
  id: string;
  pinned: boolean;
  rank: number | null;
}

/**
 * Put `moved` at `index` among `others` (the ids already in the zone, without it) and give the whole zone ranks
 * 0, 1, 2…, so the order holds even where some sessions had no rank. Returns only what changed.
 */
export function placeIn(others: SessionRecord[], moved: SessionRecord, index: number, pinned: boolean): Arrangement[] {
  const order = [...others];
  order.splice(Math.max(0, Math.min(index, order.length)), 0, moved);
  const out: Arrangement[] = [];
  order.forEach((r, rank) => {
    const wasPinned = r.pinned_at != null;
    const isMoved = r.id === moved.id;
    if (isMoved ? r.sort_rank !== rank || wasPinned !== pinned : r.sort_rank !== rank) out.push({ id: r.id, pinned: isMoved ? pinned : wasPinned, rank });
  });
  return out;
}

/** The group order after dragging `key` to `index` among the other groups */
export function placeGroup(keys: string[], key: string, index: number): string[] {
  const others = keys.filter((k) => k !== key);
  others.splice(Math.max(0, Math.min(index, others.length)), 0, key);
  return others;
}

/**
 * Sessions represented by tabs on screen or in views put away — including companion tabs (Git, Files, diffs,
 * terminals, subagents, Ultra Workflows) and preview tabs anchored to a session   t
 */
export function openSessionIds(
  open: Iterable<string>,
  previews: Record<string, { anchor: string }>,
  viewTabs: readonly { view?: SessionLayout | null }[],
  isSession: (id: string) => boolean = () => true,
): Set<string> {
  const out = new Set<string>();
  const add = (tabId: string, pages: Record<string, { anchor: string }>) => {
    const owner = tabOwner(tabId, pages, isSession);
    if (owner) out.add(owner);
  };
  for (const id of open) add(id, previews);
  for (const v of viewTabs) {
    if (!v.view) continue;
    for (const id of shownTabs(v.view)) add(id, v.view.pages);
  }
  return out;
}

/**
 * Rows the "Hide suspended" filter leaves out: suspended sessions, except pinned ones and those open in a pane (the
 * filter tidies the list; it never hides what is on screen or what was pinned to stay in sight)
 */
export function hiddenBySuspendFilter(records: readonly SessionRecord[], open: ReadonlySet<string>): Set<string> {
  return new Set(records.filter((r) => r.status === "suspended" && r.pinned_at == null && !open.has(r.id)).map((r) => r.id));
}

/** The name of a group in the order and the hidden list. A linked computer's conversations are a group of their own */
export const groupNameOf = (key: string, pc?: string) => (pc && key === CHAT_GROUP ? `${CHAT_GROUP}${pc}` : key);

/**
 * The groups without the hidden ones. Like the filter for suspended sessions, hiding never takes away what is on
 * screen or needs a look: a hidden group still shows the sessions in `keep`, and only those
 */
export function withoutHidden<R extends { id: string }>(
  groups: [string, R[]][],
  hidden: readonly string[],
  keep: ReadonlySet<string>,
  pc?: string,
): [string, R[]][] {
  if (hidden.length === 0) return groups;
  return groups.flatMap(([key, rows]): [string, R[]][] => {
    if (!hidden.includes(groupNameOf(key, pc))) return [[key, rows]];
    const kept = rows.filter((r) => keep.has(r.id));
    return kept.length ? [[key, kept]] : [];
  });
}

/** A new order of the groups in the list, with the places of those not in it (hidden, or without a session now) kept after it */
export const keepingRest = (order: string[], saved: string[] = []) => [...order, ...saved.filter((k) => !order.includes(k))];

/** The group order after moving `key` one place up (-1) or down (1) among `shown` */
export function stepGroup(shown: string[], key: string, by: -1 | 1, saved: string[] = []): string[] {
  return keepingRest(placeGroup(shown, key, shown.indexOf(key) + by), saved);
}
