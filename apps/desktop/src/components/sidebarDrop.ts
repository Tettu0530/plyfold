// Dropping inside the sidebar: a session reorders (or pins, or unpins), a group header reorders the groups.
// The sidebar marks its parts for this: [data-sidebar-list] around everything, [data-reorder-zone] (the pinned
// section, or `group:<key>`) with [data-reorder-head] and [data-reorder-row] (a session id) inside, and
// [data-group-key] around each repository group.
import { useStore } from "@/state/store";
import { groupKeyOf, keepingRest, PINNED_ZONE, placeGroup, placeIn, zoneOfGroup } from "@/state/sidebarOrder";
import type { DragItem } from "./pane/dnd";

export interface ReorderTarget {
  zone: "reorder";
  /** The insertion line, in viewport pixels */
  rect: DOMRect;
  apply: () => void;
}

const LINE = 2;
const line = (container: DOMRect, y: number) => new DOMRect(container.left + 8, y - LINE / 2, container.width - 16, LINE);
const middle = (el: Element) => {
  const r = el.getBoundingClientRect();
  return (r.top + r.bottom) / 2;
};

/** undefined: the pointer is not over the sidebar (the panes decide). null: over it, but nothing happens here */
export function sidebarTarget(x: number, y: number, item: DragItem): ReorderTarget | null | undefined {
  const hit = document.elementFromPoint(x, y);
  const list = hit?.closest<HTMLElement>("[data-sidebar]");
  if (!list) return undefined;
  if (item.kind === "group") return groupTarget(x, y, item.key);
  if (item.kind !== "session") return null;
  const state = useStore.getState();
  const moved = state.sessions[item.id]?.record;
  const zoneEl = hit?.closest<HTMLElement>("[data-reorder-zone]");
  if (!moved || !zoneEl) return null;
  const zone = zoneEl.dataset.reorderZone;
  const pinned = zone === PINNED_ZONE;
  // Only the pinned section and the session's own group take it (a session never changes repository by dragging)
  if (!pinned && zone !== zoneOfGroup(groupKeyOf(moved))) return null;
  const manual = state.settings.sidebar_sort === "manual";
  const placed = pinned || manual;
  // Unpinned, in recent order, in its own group: there is nothing to place unless it was pinned (dropping it unpins it)
  if (!placed && moved.pinned_at == null) return null;

  const rows = [...zoneEl.querySelectorAll<HTMLElement>("[data-reorder-row]")].filter((el) => el.dataset.reorderRow !== item.id);
  const index = Math.max(
    0,
    rows.findIndex((el) => y < middle(el)),
  );
  const at = rows.findIndex((el) => y < middle(el)) < 0 ? rows.length : index;
  const box = zoneEl.getBoundingClientRect();
  const lineY =
    !placed || rows.length === 0
      ? (zoneEl.querySelector("[data-reorder-head]")?.getBoundingClientRect().bottom ?? box.top)
      : at < rows.length
        ? rows[at].getBoundingClientRect().top - 1
        : rows[rows.length - 1].getBoundingClientRect().bottom + 1;
  const others = rows.map((el) => state.sessions[el.dataset.reorderRow ?? ""]?.record).filter((r) => !!r);
  return {
    zone: "reorder",
    rect: line(box, lineY),
    apply: () => {
      const updates = placed ? placeIn(others, moved, at, pinned) : [{ id: moved.id, pinned: false, rank: null }];
      if (updates.length) void state.arrangeSessions(updates);
    },
  };
}

function groupTarget(_x: number, y: number, key: string): ReorderTarget | null {
  const state = useStore.getState();
  const all = [...document.querySelectorAll<HTMLElement>("[data-group-key]")];
  const others = all.filter((el) => el.dataset.groupKey !== key);
  if (all.length < 2) return null;
  const found = others.findIndex((el) => y < middle(el));
  const at = found < 0 ? others.length : found;
  const container = document.querySelector<HTMLElement>("[data-sidebar-list]")?.getBoundingClientRect();
  if (!container) return null;
  const lineY = at < others.length ? others[at].getBoundingClientRect().top - 1 : others[others.length - 1].getBoundingClientRect().bottom + 1;
  return {
    zone: "reorder",
    rect: line(container, lineY),
    apply: () =>
      void state.saveSettings({
        sidebar_group_order: keepingRest(
          placeGroup(
            all.map((el) => el.dataset.groupKey ?? ""),
            key,
            at,
          ),
          state.settings.sidebar_group_order,
        ),
      }),
  };
}
