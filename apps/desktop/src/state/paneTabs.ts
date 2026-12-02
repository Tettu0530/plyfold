import { freeSlot, leaves, removeSlot, splitAt, type Edge, type LayoutNode } from "./layout";

export interface PaneTabs {
  /** Selected tab per slot. Slots in the split tree can be empty. */
  panes: (string | null)[];
  /** Ordered tabs for slots with more than one tab. Single tabs are stored in panes. */
  paneTabs: Record<number, string[]>;
}

const EMPTY: readonly string[] = [];
export function tabsAt(s: PaneTabs, slot: number): readonly string[] {
  const active = s.panes[slot];
  return active ? (s.paneTabs[slot] ?? [active]) : EMPTY;
}

type TabLayout = PaneTabs & { layout: LayoutNode; focusedPane: number };

export function paneOf(s: TabLayout, id: string): number | undefined {
  return leaves(s.layout).find((slot) => tabsAt(s, slot).includes(id));
}

export function setTabs(s: PaneTabs, slot: number, tabs: string[], active: string | null): PaneTabs {
  const panes = [...s.panes];
  while (panes.length <= slot) panes.push(null);
  panes[slot] = active;
  const paneTabs = { ...s.paneTabs };
  if (tabs.length > 1) paneTabs[slot] = tabs;
  else delete paneTabs[slot];
  return { panes, paneTabs };
}

export function replaceTab(s: TabLayout, from: string, to: string): PaneTabs {
  const slot = paneOf(s, from);
  if (slot === undefined) return { panes: s.panes, paneTabs: s.paneTabs };
  return setTabs(
    s,
    slot,
    tabsAt(s, slot).map((tab) => (tab === from ? to : tab)),
    s.panes[slot] === from ? to : s.panes[slot],
  );
}

export function detachTab(s: TabLayout, slot: number, id: string) {
  return detachTabs(s, slot, [id]);
}

export function detachTabs(s: TabLayout, slot: number, ids: readonly string[]) {
  const tabs = tabsAt(s, slot);
  const selected = s.panes[slot];
  const remaining = tabs.filter((tab) => !ids.includes(tab));
  const active =
    selected && ids.includes(selected)
      ? (tabs
          .slice(0, tabs.indexOf(selected))
          .reverse()
          .find((tab) => !ids.includes(tab)) ??
        remaining[0] ??
        null)
      : selected;
  const layout = remaining.length ? s.layout : (removeSlot(s.layout, slot) ?? s.layout);
  return { ...setTabs(s, slot, remaining, active), layout, paneCount: leaves(layout).length };
}

/** A numeric placement is the gap index in the current row, before removing the dragged tab. */
export function placeTab(s: TabLayout, id: string, pane?: number, placement?: number | Edge) {
  const source = paneOf(s, id);
  const target = pane ?? source ?? s.focusedPane;
  if (!leaves(s.layout).includes(target)) return null;
  const edge = typeof placement === "string" ? placement : undefined;
  const tabs = tabsAt(s, target);
  if (source === target && edge && tabs.length === 1) return null;
  if (source === target && placement === undefined) {
    return { ...setTabs(s, target, [...tabs], id), focusedPane: target };
  }

  const remaining = source !== undefined && (source !== target || edge) ? detachTab(s, source, id) : s;
  if (edge) {
    const slot = freeSlot(remaining.layout);
    const layout = splitAt(remaining.layout, target, edge, slot);
    return { ...setTabs(remaining, slot, [id], id), layout, paneCount: leaves(layout).length, focusedPane: slot };
  }

  const next = tabs.filter((tab) => tab !== id);
  const oldIndex = tabs.indexOf(id);
  const gap = typeof placement === "number" ? placement : tabs.length;
  const index = gap - (oldIndex >= 0 && oldIndex < gap ? 1 : 0);
  next.splice(Math.max(0, Math.min(next.length, index)), 0, id);
  return { ...setTabs(remaining, target, next, id), layout: remaining.layout, paneCount: leaves(remaining.layout).length, focusedPane: target };
}
