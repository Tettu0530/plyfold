// View tabs (proof of concept): the pane layouts open side by side in the title bar, one on screen at a time.
//
// A view holds one or more sessions with their companion panes. The view on screen lives in the store's own layout
// fields and has `view: null` here; the others keep the layout they had when they were left. A session is in at most
// one view, so opening it always leads to the same place. Pure functions only (the store applies them).

import { leaves, preset } from "./layout";
import { paneOf, placeTab, replaceTab, setTabs, tabsAt } from "./paneTabs";
import { filterView, isSessionTab, parseSaved, persistable, shownTabs, tabOwner, type SessionLayout, type ViewShape } from "./sessionLayouts";

export interface ViewTab {
  id: string;
  /** Null for the view on screen */
  view: SessionLayout | null;
  /** Set by the user; without one the tab is named after its sessions */
  name?: string;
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

/** Put a view's tab before another one, or last (null). The same list when nothing moves */
export function placeView(views: ViewTab[], id: string, before: string | null): ViewTab[] {
  const moved = views.find((tab) => tab.id === id);
  if (!moved || before === id) return views;
  const rest = views.filter((tab) => tab !== moved);
  const at = before === null ? rest.length : rest.findIndex((tab) => tab.id === before);
  if (at < 0) return views;
  const next = [...rest.slice(0, at), moved, ...rest.slice(at)];
  return next.every((tab, i) => tab === views[i]) ? views : next;
}

/** A draft that became a session while its view was put away */
export function replaceInViews(views: ViewTab[], from: string, to: string): ViewTab[] {
  if (!viewWith(views, from)) return views;
  return views.map((tab) => (tab.view && shownTabs(tab.view).includes(from) ? { ...tab, view: { ...tab.view, ...replaceTab(tab.view, from, to) } } : tab));
}

/** Open a tab to the right of `beside`, in the view put away that holds it. Null when none does */
export function besideInViews(views: ViewTab[], beside: string, id: string): ViewTab[] | null {
  const at = viewWith(views, beside);
  if (!at?.view) return null;
  const placed = placeTab(at.view, id, paneOf(at.view, beside), "right");
  if (!placed || !("layout" in placed)) return null;
  const { layout, panes, paneTabs, focusedPane } = placed;
  return views.map((tab) => (tab === at ? { ...tab, view: { ...at.view!, layout, panes, paneTabs, focusedPane } } : tab));
}

/** The layouts put away, by view, together with the ones kept for closed sessions (for terminals still running in them) */
export function putAway(saved: Record<string, SessionLayout>, views: readonly ViewTab[]): Record<string, SessionLayout> {
  const out = { ...saved };
  for (const tab of views) if (tab.view) out[`view:${tab.id}`] = tab.view;
  return out;
}

/** `live` is the view on screen: it is saved like the others, so all of them come back the same way */
export function serializeViews(views: readonly ViewTab[], live: SessionLayout): string {
  const current = views.find((tab) => !tab.view)?.id;
  const tabs = views.flatMap((tab) => {
    const view = tab.view ?? live;
    const kept = filterView(view, persistable);
    return shownTabs(kept).length ? [{ ...tab, view: { ...view, ...kept } }] : [];
  });
  return JSON.stringify({ version: 2, current, tabs });
}

/** What serializeViews wrote, with the view on screen apart. Null when nothing usable was saved */
export function parseViews(raw: unknown): { tabs: ViewTab[]; live: SessionLayout | null } | null {
  const saved = raw as { version?: unknown; current?: unknown; tabs?: unknown } | null;
  if (!saved || saved.version !== 2 || !Array.isArray(saved.tabs)) return null;
  const tabs: ViewTab[] = [];
  for (const tab of saved.tabs as Partial<ViewTab>[]) {
    if (!tab || typeof tab.id !== "string") continue;
    const view = parseSaved({ version: 1, views: { [tab.id]: tab.view } })[tab.id];
    if (!view) continue;
    tabs.push({ id: tab.id, view, ...(typeof tab.name === "string" ? { name: tab.name } : {}) });
  }
  if (!tabs.length) return null;
  const current = tabs.find((tab) => tab.id === saved.current);
  // The view on screen was not saved (only a draft in it, say): an empty one stands for it
  if (!current) return { tabs: [...tabs, { id: newViewId(), view: null }], live: null };
  return { tabs: tabs.map((tab) => (tab === current ? { ...tab, view: null } : tab)), live: current.view };
}

/** The sessions selected in the panes of a view, in reading order */
export const frontSessions = (v: ViewShape) => leaves(v.layout).flatMap((slot) => (v.panes[slot] && isSessionTab(v.panes[slot]) ? [v.panes[slot]] : []));

/** What a view's tab in the title bar is named after: its sessions, the ones in front first, or else its first tab */
export function viewNames(v: ViewShape): string[] {
  const all = leaves(v.layout).flatMap((slot) => [...tabsAt(v, slot)]);
  const front = frontSessions(v);
  const sessions = [...front, ...all.filter((id) => isSessionTab(id) && !front.includes(id))];
  return sessions.length ? sessions : all.slice(0, 1);
}
