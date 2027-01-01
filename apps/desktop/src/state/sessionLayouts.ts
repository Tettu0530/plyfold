// Per-session working views. Pure functions only (the store applies them).
//
// A session's view is the pane layout around it when it was last on screen: the split tree, the tabs of each pane
// (its Git, Files and diff panes, previews, file viewers and terminals, and any other session beside it) and its
// side panel. Opening a session from the sidebar or the jump palette saves the view being left under its session and
// brings back the one saved for the session opened. A session without a saved view gets the app-wide layout, with
// the companion panes of the session left behind taken away.

import { leaves, removeSlot, validLayout, type LayoutNode } from "./layout";
import {
  diffSessionOf,
  filesSessionOf,
  gitSessionOf,
  HOME_TERMINAL,
  isArtifact,
  isCompare,
  isDiff,
  isDraft,
  isFile,
  isFiles,
  isGit,
  isPreview,
  isSubagent,
  isTerminal,
  isUltra,
  subagentTargetOf,
  terminalSessionOf,
  ultraTargetOf,
} from "./paneIds";
import { setTabs, tabsAt, type PaneTabs } from "./paneTabs";

/** The side panel kinds a saved view brings back. A side chat is left out: opening it starts an agent */
export type SavedSidePanel = { tab: "diff" | "git" | "files" | "plan" | "shells" | "review" };
const SAVED_TABS: ReadonlySet<string> = new Set<SavedSidePanel["tab"]>(["diff", "git", "files", "plan", "shells", "review"]);

export interface ViewShape extends PaneTabs {
  layout: LayoutNode;
  focusedPane: number;
}

export interface SessionLayout extends ViewShape {
  sidePanel: SavedSidePanel | null;
  /** The web pages of its preview tabs, so they open again after a restart */
  pages: Record<string, { url: string; anchor: string }>;
  /** When it was saved (the oldest go first past MAX_SAVED) */
  at: number;
}

/** At most this many sessions keep a saved view */
export const MAX_SAVED = 60;
export const SESSION_LAYOUTS_KEY = "plyfold.sessionLayouts";

/** Companion tabs: they belong to a session's working view rather than standing on their own */
export const isCompanion = (id: string) => isGit(id) || isFiles(id) || isDiff(id) || isTerminal(id) || isPreview(id) || isFile(id) || isSubagent(id);

/** A tab that shows a session itself (not a draft, companion, comparison, artifact or Ultra Workflow) */
export const isSessionTab = (id: string): boolean => !isDraft(id) && !isCompanion(id) && !isCompare(id) && !isArtifact(id) && !isUltra(id);

/**
 * The session a tab belongs to: a session tab is its own; a Git, Files, diff or terminal tab names its session; a
 * subagent its parent; a preview the session it was opened from (when its anchor names one). Null for the rest
 */
export function tabOwner(id: string, previews: Record<string, { anchor: string }> = {}, isSession: (id: string) => boolean = () => true): string | null {
  if (isGit(id)) return gitSessionOf(id);
  if (isFiles(id)) return filesSessionOf(id);
  if (isDiff(id)) return diffSessionOf(id);
  if (isTerminal(id)) {
    const s = terminalSessionOf(id);
    return s === HOME_TERMINAL ? null : s;
  }
  if (isSubagent(id)) return subagentTargetOf(id)?.parentId ?? null;
  if (isUltra(id)) return ultraTargetOf(id)?.sessionId ?? null;
  if (isPreview(id)) {
    // Anchors look like "<session id>" or "<session id>:<what opened it>"
    const anchor = previews[id]?.anchor ?? "";
    const head = anchor.split(":")[0];
    return head && isSession(head) ? head : null;
  }
  if (isFile(id) || isCompare(id) || isArtifact(id) || isDraft(id)) return null;
  return id;
}

/** Every tab in the shown panes */
export const shownTabs = (v: ViewShape) => leaves(v.layout).flatMap((slot) => tabsAt(v, slot));

/** The session whose view is on screen: the owner of the focused tab, if it is a session */
export function viewOwnerOf(v: ViewShape, previews: Record<string, { anchor: string }>, isSession: (id: string) => boolean): string | null {
  const focused = v.panes[v.focusedPane];
  if (!focused) return null;
  const owner = tabOwner(focused, previews, isSession);
  return owner && isSession(owner) ? owner : null;
}

/** Keep only the tabs `keep` accepts; panes this leaves with nothing go (at least one pane stays; empty ones stay) */
export function filterView(v: ViewShape, keep: (id: string) => boolean): ViewShape {
  let layout = v.layout;
  let tabs: PaneTabs = { panes: v.panes, paneTabs: v.paneTabs };
  for (const slot of leaves(v.layout)) {
    const before = tabsAt(tabs, slot);
    const kept = before.filter(keep);
    if (kept.length === before.length) continue;
    const selected = tabs.panes[slot];
    tabs = setTabs(tabs, slot, kept, selected && kept.includes(selected) ? selected : (kept[0] ?? null));
    if (kept.length === 0 && leaves(layout).length > 1) layout = removeSlot(layout, slot) ?? layout;
  }
  const shown = leaves(layout);
  const panes = tabs.panes.map((id, slot) => (shown.includes(slot) ? id : null));
  const paneTabs = Object.fromEntries(Object.entries(tabs.paneTabs).filter(([slot]) => shown.includes(Number(slot))));
  return { layout, panes, paneTabs, focusedPane: shown.includes(v.focusedPane) ? v.focusedPane : shown[0] };
}

/**
 * The view for a session that has none saved: the layout on screen, without the companion tabs of other sessions,
 * and with the session in place of the one being left (or in the focused pane)
 */
export function defaultView(v: ViewShape, target: string, leaving: string | null, previews: Record<string, { anchor: string }>): ViewShape {
  const leavingSlot = leaving ? leaves(v.layout).find((slot) => tabsAt(v, slot).includes(leaving)) : undefined;
  const kept = filterView(v, (id) => id === leaving || id === target || !isCompanion(id) || tabOwner(id, previews) === target);
  const shown = leaves(kept.layout);
  const slot = leavingSlot !== undefined && shown.includes(leavingSlot) ? leavingSlot : kept.focusedPane;
  // The target leaves any other pane it was in, and takes the place of the session being left
  let tabs: PaneTabs = { panes: kept.panes, paneTabs: kept.paneTabs };
  for (const other of shown) {
    if (other === slot || !tabsAt(tabs, other).includes(target)) continue;
    const rest = tabsAt(tabs, other).filter((id) => id !== target);
    tabs = setTabs(tabs, other, rest, rest.includes(tabs.panes[other] ?? "") ? tabs.panes[other] : (rest[0] ?? null));
  }
  const here = tabsAt(tabs, slot);
  const next = here.includes(target) ? [...here] : leaving && here.includes(leaving) ? here.map((id) => (id === leaving ? target : id)) : [...here, target];
  tabs = setTabs(tabs, slot, next, target);
  return { layout: kept.layout, ...tabs, focusedPane: slot };
}

/** A saved view checked against what exists now; null when it no longer shows its session */
export function usableView(saved: SessionLayout, target: string, exists: (id: string) => boolean): ViewShape | null {
  const view = filterView(saved, exists);
  const slot = leaves(view.layout).find((s) => tabsAt(view, s).includes(target));
  if (slot === undefined) return null;
  // Its session comes back selected and focused
  return { ...view, ...setTabs(view, slot, [...tabsAt(view, slot)], target), focusedPane: slot };
}

/** What to save for a session's view now on screen */
export function captureView(
  v: ViewShape,
  sidePanel: { tab: string } | null | undefined,
  previews: Record<string, { url: string; anchor: string }>,
  at: number,
): SessionLayout {
  const pages: SessionLayout["pages"] = {};
  for (const id of shownTabs(v)) if (isPreview(id) && previews[id]) pages[id] = { url: previews[id].url, anchor: previews[id].anchor };
  const kept = sidePanel && SAVED_TABS.has(sidePanel.tab) ? ({ tab: sidePanel.tab } as SavedSidePanel) : null;
  return { layout: v.layout, panes: v.panes, paneTabs: v.paneTabs, focusedPane: v.focusedPane, sidePanel: kept, pages, at };
}

/** Terminal tabs kept in saved views but not on screen: they stay running, out of sight, until their view returns */
export function parkedTerminals(saved: Record<string, SessionLayout>, shown: readonly string[]): { id: string; slot: number }[] {
  const on = new Set(shown);
  const out = new Map<string, number>();
  for (const view of Object.values(saved)) {
    for (const slot of leaves(view.layout)) {
      for (const id of tabsAt(view, slot)) if (isTerminal(id) && !on.has(id) && !out.has(id)) out.set(id, slot);
    }
  }
  return [...out].map(([id, slot]) => ({ id, slot }));
}

/** Keep the newest MAX_SAVED */
export function trimSaved(saved: Record<string, SessionLayout>, max = MAX_SAVED): Record<string, SessionLayout> {
  const entries = Object.entries(saved);
  if (entries.length <= max) return saved;
  return Object.fromEntries(entries.sort((a, b) => b[1].at - a[1].at).slice(0, max));
}

/**
 * Tabs that can come back after a restart. Drafts, artifacts and subagent peeks need state that is gone by then, and a
 * terminal's shell ends with the app (a saved one would start a shell out of sight, as a parked terminal)
 */
export const persistable = (id: string) => !isDraft(id) && !isArtifact(id) && !isSubagent(id) && !isTerminal(id);

/** For localStorage: only what can come back after a restart */
export function serializeSaved(saved: Record<string, SessionLayout>): string {
  const out: Record<string, SessionLayout> = {};
  for (const [id, view] of Object.entries(trimSaved(saved))) {
    const kept = filterView(view, persistable);
    if (!shownTabs(kept).includes(id)) continue;
    const pages = Object.fromEntries(Object.entries(view.pages).filter(([page]) => shownTabs(kept).includes(page)));
    out[id] = { ...kept, sidePanel: view.sidePanel, pages, at: view.at };
  }
  return JSON.stringify({ version: 1, views: out });
}

/** Read what serializeSaved wrote; anything malformed is dropped */
export function parseSaved(raw: unknown): Record<string, SessionLayout> {
  if (!raw || typeof raw !== "object") return {};
  const views = (raw as { version?: unknown; views?: unknown }).views;
  if ((raw as { version?: unknown }).version !== 1 || !views || typeof views !== "object") return {};
  const out: Record<string, SessionLayout> = {};
  for (const [id, value] of Object.entries(views as Record<string, unknown>)) {
    const v = value as Partial<SessionLayout> | null;
    if (!v || typeof v !== "object" || !Array.isArray(v.panes)) continue;
    const layout = validLayout(v.layout);
    if (!layout) continue;
    const panes = v.panes.map((p) => (typeof p === "string" ? p : null));
    const paneTabs: Record<number, string[]> = {};
    if (v.paneTabs && typeof v.paneTabs === "object") {
      for (const [slot, tabs] of Object.entries(v.paneTabs)) {
        if (Array.isArray(tabs) && tabs.every((t) => typeof t === "string")) paneTabs[Number(slot)] = tabs;
      }
    }
    const shown = leaves(layout);
    const focusedPane = typeof v.focusedPane === "number" && shown.includes(v.focusedPane) ? v.focusedPane : shown[0];
    const pages: SessionLayout["pages"] = {};
    for (const [page, p] of Object.entries(v.pages ?? {})) {
      if (p && typeof p.url === "string" && typeof p.anchor === "string") pages[page] = { url: p.url, anchor: p.anchor };
    }
    const side = v.sidePanel && typeof v.sidePanel === "object" ? (v.sidePanel as { tab?: unknown }).tab : null;
    const sidePanel = typeof side === "string" && SAVED_TABS.has(side) ? ({ tab: side } as SavedSidePanel) : null;
    out[id] = { layout, panes, paneTabs, focusedPane, sidePanel, pages, at: typeof v.at === "number" ? v.at : 0 };
  }
  return out;
}
