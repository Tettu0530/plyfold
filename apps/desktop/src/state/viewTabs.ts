// View tabs (proof of concept): the pane layouts open side by side in the title bar, one on screen at a time.
//
// A view holds one or more sessions with their companion panes. The view on screen lives in the store's own layout
// fields and has `view: null` here; the others keep the layout they had when they were left. A session is in at most
// one view, so opening it always leads to the same place. Pure functions only (the store applies them).

import { leaves, preset } from "./layout";
import { replaceTab, setTabs, tabsAt } from "./paneTabs";
import { filterView, isSessionTab, parseSaved, persistable, shownTabs, tabOwner, type SessionLayout, type ViewShape } from "./sessionLayouts";

export interface ViewTab {
  id: string;
  /** Null for the view on screen */
  view: SessionLayout | null;
}

export const VIEW_TABS_KEY = "plyfold.viewTabs";

export const newViewId = () => crypto.randomUUID();

/** A layout of one pane with these tabs, the first one selected */
export const singleView = (tabs: string[]): ViewShape => ({
  layout: preset(1),
  ...setTabs({ panes: [null, null, null, null], paneTabs: {} }, 0, tabs, tabs[0] ?? null),
  focusedPane: 0,
});

export const viewSessions = (v: ViewShape) => shownTabs(v).filter(isSessionTab);

/** The view put away that holds this tab */
export const viewWith = (views: readonly ViewTab[], id: string) => views.find((v) => v.view && shownTabs(v.view).includes(id));

/** Take tabs, and the companion tabs of sessions among them, out of the views put away. Views left empty go */
export function withoutTabs(views: ViewTab[], ids: ReadonlySet<string>): ViewTab[] {
  let changed = false;
  const next = views.flatMap((tab) => {
    if (!tab.view) return [tab];
    const kept = filterView(tab.view, (id) => !ids.has(id) && !ids.has(tabOwner(id, tab.view!.pages) ?? ""));
    if (shownTabs(kept).length === shownTabs(tab.view).length) return [tab];
    changed = true;
    return shownTabs(kept).length ? [{ ...tab, view: { ...tab.view, ...kept } }] : [];
  });
  return changed ? next : views;
}

/** A draft that became a session while its view was put away */
export function replaceInViews(views: ViewTab[], from: string, to: string): ViewTab[] {
  if (!viewWith(views, from)) return views;
  return views.map((tab) => (tab.view && shownTabs(tab.view).includes(from) ? { ...tab, view: { ...tab.view, ...replaceTab(tab.view, from, to) } } : tab));
}

/** The layouts put away, by view, together with the ones kept for closed sessions (for terminals still running in them) */
export function putAway(saved: Record<string, SessionLayout>, views: readonly ViewTab[]): Record<string, SessionLayout> {
  const out = { ...saved };
  for (const tab of views) if (tab.view) out[`view:${tab.id}`] = tab.view;
  return out;
}

export function serializeViews(views: readonly ViewTab[]): string {
  const tabs = views.flatMap((tab) => {
    if (!tab.view) return [tab];
    const kept = filterView(tab.view, persistable);
    return shownTabs(kept).length ? [{ id: tab.id, view: { ...tab.view, ...kept } }] : [];
  });
  return JSON.stringify({ version: 1, tabs });
}

/** Null when nothing usable was saved. Exactly one tab stands for the view on screen */
export function parseViews(raw: unknown): ViewTab[] | null {
  const tabs = (raw as { version?: unknown; tabs?: unknown } | null)?.tabs;
  if ((raw as { version?: unknown } | null)?.version !== 1 || !Array.isArray(tabs)) return null;
  const out: ViewTab[] = [];
  for (const tab of tabs as Partial<ViewTab>[]) {
    if (!tab || typeof tab.id !== "string") continue;
    if (tab.view === null) {
      if (!out.some((t) => t.view === null)) out.push({ id: tab.id, view: null });
      continue;
    }
    const view = parseSaved({ version: 1, views: { [tab.id]: tab.view } })[tab.id];
    if (view) out.push({ id: tab.id, view });
  }
  return out.some((t) => t.view === null) ? out : null;
}

/** The tabs of a view in reading order, sessions first: what its tab in the title bar is named after */
export function viewNames(v: ViewShape): string[] {
  const all = leaves(v.layout).flatMap((slot) => [...tabsAt(v, slot)]);
  const sessions = all.filter(isSessionTab);
  return sessions.length ? sessions : all.slice(0, 1);
}
