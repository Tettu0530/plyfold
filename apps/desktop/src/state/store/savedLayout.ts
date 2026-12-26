// The pane layout and views as they are kept across restarts

import type { PaneTabs } from "../paneTabs";
import { type LayoutNode, leaves, preset, validLayout } from "../layout";
import { isArtifact, isCompare, isDiff, isDraft, isFile, isFiles, isGit, isPreview, isSubagent, isTerminal } from "../paneIds";
import { parseSaved, SESSION_LAYOUTS_KEY, type SessionLayout } from "../sessionLayouts";
import { newViewId, parseViews, VIEW_TABS_KEY, type ViewTab } from "../viewTabs";

// Pane layout and the sessions shown in panes (restored at launch)
export const LAYOUT_KEY = "plyfold.layout";
interface Layout extends PaneTabs {
  /** The split tree (state/layout.ts) */
  layout: LayoutNode;
  /** The focused slot */
  focusedPane: number;
  sidebarOpen: boolean;
  sidebarWidth: number;
}

/** Sidebar width bounds and default (px) */
export const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 420;
export const SIDEBAR_DEFAULT = 220;
export const clampSidebar = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, v))) : SIDEBAR_DEFAULT;

/** Restore the saved layout against current sessions (deleted sessions and drafts become empty panes) */
export function restoreLayout(saved: unknown, exists: (id: string) => boolean): Layout | null {
  if (!saved || typeof saved !== "object") return null;
  const o = saved as Partial<Layout> & { paneCount?: unknown };
  if (!Array.isArray(o.panes)) return null;
  // Older saves had a pane count (1 / 2 / 4) instead of a tree
  const legacy = o.paneCount === 1 || o.paneCount === 2 || o.paneCount === 4 ? preset(o.paneCount) : null;
  const layout = validLayout(o.layout) ?? legacy;
  if (!layout) return null;
  const visible = leaves(layout);
  const size = Math.max(4, ...visible.map((i) => i + 1));
  const panes: (string | null)[] = Array.from({ length: size }, () => null);
  const paneTabs: PaneTabs["paneTabs"] = {};
  const seen = new Set<string>();
  for (const slot of visible) {
    const active = o.panes[slot];
    const savedTabs = o.paneTabs?.[slot];
    const candidates: unknown[] = Array.isArray(savedTabs) ? [...savedTabs, active] : [active];
    const tabs = candidates.filter((id): id is string => {
      if (typeof id !== "string" || !restorableTab(id) || !exists(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    panes[slot] = active && tabs.includes(active) ? active : (tabs[0] ?? null);
    if (tabs.length > 1) paneTabs[slot] = tabs;
  }
  const focusedPane = typeof o.focusedPane === "number" && visible.includes(o.focusedPane) ? o.focusedPane : visible[0];
  return { panes, paneTabs, layout, focusedPane, sidebarOpen: o.sidebarOpen !== false, sidebarWidth: clampSidebar(o.sidebarWidth) };
}

function restorableTab(id: string) {
  return (
    !isDraft(id) &&
    !isPreview(id) &&
    !isArtifact(id) &&
    !isGit(id) &&
    !isDiff(id) &&
    !isFiles(id) &&
    !isFile(id) &&
    !isTerminal(id) &&
    !isCompare(id) &&
    !isSubagent(id)
  );
}

export function readSessionLayouts(): Record<string, SessionLayout> {
  try {
    const raw = localStorage.getItem(SESSION_LAYOUTS_KEY);
    return raw ? parseSaved(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

export function readViewTabs(): { tabs: ViewTab[]; live: SessionLayout | null } {
  try {
    const raw = localStorage.getItem(VIEW_TABS_KEY);
    const views = raw ? parseViews(JSON.parse(raw)) : null;
    if (views) return views;
  } catch {
    // Start with one view
  }
  return { tabs: [{ id: newViewId(), view: null }], live: null };
}

export function readLayout(): unknown {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
