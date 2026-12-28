// Drag and drop for panes, built on pointer events (Tauri takes over the webview's native drag-and-drop for files,
// so HTML5 drag events are not reliable here).
//
// Tabs and sidebar sessions insert into a tab strip, join a pane at its center, or split along its edges.
// Dragging a pane header moves the entire group. Dragging a view's tab in the title bar reorders the views.
// While dragging, the target pane is blurred and the drop area is outlined with a label saying what will happen.
// esc cancels. A drag starts only after the pointer moves a few pixels, so clicks stay clicks
import { ArrowDownToLine, ArrowLeftToLine, ArrowRightToLine, ArrowUpToLine, ArrowLeftRight, PanelTop } from "lucide-react";
import { create } from "zustand";

import { useT, type MessageKey } from "@/i18n";
import type { Edge } from "@/state/layout";
import { paneOf, tabsAt } from "@/state/paneTabs";
import { useStore } from "@/state/store";
import { ProviderLogo } from "../icons";
import { sidebarTarget, type ReorderTarget } from "../sidebarDrop";

type Zone = Edge | "center";
export type DragItem =
  /** `tab`: what opens in its place (an Ultra Workflow's tab) */
  | { kind: "session"; id: string; title: string; agent?: string; tab?: string }
  | { kind: "tab"; id: string; title: string; agent?: string }
  | { kind: "pane"; slot: number; title: string; agent?: string }
  /** A view's tab in the title bar, dragged to reorder the views */
  | { kind: "view"; id: string; title: string; agent?: undefined }
  /** A sidebar group header, dragged to reorder the groups */
  | { kind: "group"; key: string; title: string; agent?: undefined };

type Target =
  | { zone: "view"; id: string; rect: DOMRect }
  | { slot: number; zone: Zone; rect: DOMRect }
  | { slot: number; zone: "insert"; rect: DOMRect; index: number }
  | ReorderTarget;

interface DragState {
  item: DragItem | null;
  x: number;
  y: number;
  target: Target | null;
}

const useDrag = create<DragState>(() => ({ item: null, x: 0, y: 0, target: null }));

/** Distance the pointer must move before a press becomes a drag (px) */
const THRESHOLD = 5;
/** Edge band that splits the pane (fraction of its width or height) */
const EDGE = 0.25;
/** Splitting must leave both halves at least this big (px) */
const MIN_W = 240;
const MIN_H = 160;

/** How far above or below the title bar's tabs a dragged view still finds its place (px) */
const VIEW_BAR_REACH = 40;

/** Where a dragged view goes among the tabs of the title bar */
function viewPlace(x: number, y: number, id: string): ReorderTarget | null {
  const bar = document.querySelector<HTMLElement>("[data-view-bar]");
  if (!bar) return null;
  const box = bar.getBoundingClientRect();
  if (y < box.top - VIEW_BAR_REACH || y > box.bottom + VIEW_BAR_REACH) return null;
  const tabs = [...bar.querySelectorAll<HTMLElement>("[data-view-tab]")].map((el) => ({ id: el.dataset.viewTab!, rect: el.getBoundingClientRect() }));
  const at = tabs.findIndex((tab) => x < (tab.rect.left + tab.rect.right) / 2);
  const next = at < 0 ? undefined : tabs[at];
  const from = tabs.findIndex((tab) => tab.id === id);
  const to = at < 0 ? tabs.length : at;
  // Beside itself it stays where it is
  if (from < 0 || to === from || to === from + 1) return null;
  const edge = next ? next.rect.left - 2 : tabs[tabs.length - 1].rect.right + 2;
  const left = Math.min(box.right - 2, Math.max(box.left, edge - 1));
  const { top, height } = tabs[from].rect;
  return { zone: "reorder", rect: new DOMRect(left, top, 2, height), apply: () => useStore.getState().moveView(id, next?.id ?? null) };
}

function hitTest(x: number, y: number, item: DragItem): Target | null {
  if (item.kind === "view") return viewPlace(x, y, item.id);
  // Over the sidebar a drop reorders; it never opens a pane from there
  const inSidebar = sidebarTarget(x, y, item);
  if (inSidebar !== undefined) return inSidebar;
  if (item.kind === "group") return null;
  // A session dropped on a view's tab in the title bar moves into that view
  const viewTab = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-view-tab]");
  if (viewTab) {
    const movable = item.kind !== "pane" && !!useStore.getState().sessions[item.id] && viewTab.dataset.current !== "true";
    return movable ? { zone: "view", id: viewTab.dataset.viewTab!, rect: viewTab.getBoundingClientRect() } : null;
  }
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-pane-index]");
  if (!el) return null;
  const slot = Number(el.dataset.paneIndex);
  const state = useStore.getState();
  if (item.kind === "pane" && item.slot === slot) return null;

  const bar = el.querySelector<HTMLElement>("[data-pane-tabbar]");
  const barRect = bar?.getBoundingClientRect();
  if (item.kind !== "pane" && bar && barRect && x >= barRect.left && x <= barRect.right && y >= barRect.top && y <= barRect.bottom) {
    const tabs = Array.from(bar.querySelectorAll("[data-tab-item]"), (tab) => tab.getBoundingClientRect());
    const before = tabs.findIndex((tab) => x < (tab.left + tab.right) / 2);
    const index = before < 0 ? tabsAt(state, slot).length : before;
    const position = tabs[index]?.left ?? tabs.at(-1)?.right ?? barRect.left;
    const left = Math.min(barRect.right - 2, Math.max(barRect.left, position - 1));
    return { slot, zone: "insert", index, rect: new DOMRect(left, barRect.top + 4, 2, barRect.height - 8) };
  }

  const rect = el.getBoundingClientRect();
  const rx = (x - rect.left) / rect.width;
  const ry = (y - rect.top) / rect.height;
  const distances: [Edge, number][] = [
    ["left", rx],
    ["right", 1 - rx],
    ["top", ry],
    ["bottom", 1 - ry],
  ];
  const [edge, distance] = distances.reduce((nearest, current) => (current[1] < nearest[1] ? current : nearest));
  const sizeOK = edge === "left" || edge === "right" ? rect.width / 2 >= MIN_W : rect.height / 2 >= MIN_H;
  const zone = distance < EDGE && sizeOK ? edge : "center";
  if (item.kind !== "pane" && paneOf(state, tabIdOf(item)) === slot) {
    if (zone === "center" || tabsAt(state, slot).length === 1) return null;
  }
  return { slot, zone, rect };
}

const tabIdOf = (item: Extract<DragItem, { id: string }>) => (item.kind === "session" && item.tab) || item.id;

function drop(item: DragItem, target: Target) {
  if (target.zone === "reorder") return target.apply();
  if (item.kind === "group" || item.kind === "view") return;
  const s = useStore.getState();
  if (target.zone === "view") {
    if (item.kind !== "pane") s.moveToView(item.id, target.id);
    return;
  }
  const { slot, zone } = target;
  if (item.kind === "pane") {
    if (zone !== "insert") s.movePane(item.slot, slot, zone);
    return;
  }
  if (item.kind === "tab" && paneOf(s, item.id) === undefined) return;
  if (item.kind === "session" && !s.sessions[item.id]) return;
  s.dropTab(tabIdOf(item), slot, zone === "insert" ? target.index : zone === "center" ? undefined : zone);
}

/**
 * Pointer-down handler that turns a press into a drag once the pointer moves. Ignores presses on buttons, inputs and
 * links inside the source (so its controls keep working)
 */
export function startDrag(e: React.PointerEvent, item: () => DragItem | null) {
  if (e.button !== 0) return;
  const control = (e.target as HTMLElement).closest("button, input, textarea, select, [role=separator]");
  if (control && !control.hasAttribute("data-pane-tab") && !control.hasAttribute("data-drag-ok")) return;
  const pointer = e.pointerId;
  const startX = e.clientX;
  const startY = e.clientY;
  let dragging: DragItem | null = null;
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== pointer) return;
    if (!dragging) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < THRESHOLD) return;
      const it = item();
      if (!it) return stop();
      dragging = it;
      document.body.classList.add("resizing", "dragging");
      useDrag.setState({ item: it });
    }
    useDrag.setState({ x: ev.clientX, y: ev.clientY, target: hitTest(ev.clientX, ev.clientY, dragging) });
  };
  const up = (ev: PointerEvent) => {
    if (ev.pointerId !== pointer) return;
    if (dragging) {
      const target = hitTest(ev.clientX, ev.clientY, dragging);
      if (target) drop(dragging, target);
      // Suppress the synthesized click from this release only.
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, true), 0);
    }
    stop();
  };
  const cancel = (ev: PointerEvent) => {
    if (ev.pointerId === pointer) stop();
  };
  const key = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      stop();
    }
  };
  const swallow = (ev: MouseEvent) => {
    ev.preventDefault();
    ev.stopPropagation();
  };
  const stop = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", key, true);
    document.body.classList.remove("resizing", "dragging");
    useDrag.setState({ item: null, target: null });
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", key, true);
}

const LABELS: Record<Zone, { key: MessageKey; Icon: typeof PanelTop }> = {
  center: { key: "pane.dropOpen", Icon: PanelTop },
  left: { key: "pane.dropLeft", Icon: ArrowLeftToLine },
  right: { key: "pane.dropRight", Icon: ArrowRightToLine },
  top: { key: "pane.dropTop", Icon: ArrowUpToLine },
  bottom: { key: "pane.dropBottom", Icon: ArrowDownToLine },
};

/** The part of the pane the drop will occupy */
function zoneRect(r: DOMRect, zone: Zone) {
  const inset = 8;
  const half = (v: number) => v / 2;
  const box = { left: r.left, top: r.top, width: r.width, height: r.height };
  if (zone === "left") box.width = half(r.width);
  if (zone === "right") {
    box.left = r.left + half(r.width);
    box.width = half(r.width);
  }
  if (zone === "top") box.height = half(r.height);
  if (zone === "bottom") {
    box.top = r.top + half(r.height);
    box.height = half(r.height);
  }
  return { left: box.left + inset, top: box.top + inset, width: box.width - inset * 2, height: box.height - inset * 2 };
}

/** Mounted once in the app: the blurred target, the outlined drop area with its label, and the dragged card */
export function DragLayer() {
  const t = useT();
  const { item, x, y, target } = useDrag();
  const paneTarget = target && target.zone !== "insert" && target.zone !== "reorder" && target.zone !== "view" ? target : null;
  const swap = item?.kind === "pane" && target?.zone === "center";
  const label = paneTarget
    ? swap
      ? { key: "pane.dropSwap" as MessageKey, Icon: ArrowLeftRight }
      : item?.kind === "tab" && paneTarget.zone === "center"
        ? { key: "pane.dropTab" as MessageKey, Icon: PanelTop }
        : LABELS[paneTarget.zone]
    : null;
  return (
    <>
      {item && paneTarget && (
        <div
          key={`blur-${paneTarget.slot}`}
          aria-hidden

          className="pointer-events-none fixed z-[70] bg-background/40 backdrop-blur-[3px]"
          style={{ left: paneTarget.rect.left, top: paneTarget.rect.top, width: paneTarget.rect.width, height: paneTarget.rect.height }}
        />
      )}

      {item && paneTarget && label && (
        <div
          key="zone"
          role="status"
          style={zoneRect(paneTarget!.rect, paneTarget!.zone)}
          className="pointer-events-none fixed z-[71] flex items-center justify-center rounded-[10px] border-2 border-foreground/40 bg-foreground/5"
        >
          <span className="flex items-center gap-1.5 rounded-md border bg-popover px-2 py-1 text-xs text-foreground shadow-[0_4px_12px_var(--shadow-color)]">
            <label.Icon className="size-3.5 text-muted-foreground" aria-hidden />
            {t(label.key)}
          </span>
        </div>
      )}

      {(target?.zone === "insert" || target?.zone === "reorder") && (
        <div
          aria-hidden
          style={{ left: target.rect.left, top: target.rect.top, width: target.rect.width, height: target.rect.height }}
          className="pointer-events-none fixed z-[71] rounded-full bg-foreground"
        />
      )}

      {target?.zone === "view" && (
        <div
          aria-hidden
          style={{ left: target.rect.left, top: target.rect.top, width: target.rect.width, height: target.rect.height }}
          className="pointer-events-none fixed z-[71] rounded-md border-2 border-foreground/40"
        />
      )}

      {item && (
        <div
          aria-hidden
          className="pointer-events-none fixed top-0 left-0 z-[72] flex max-w-56 items-center gap-1.5 rounded-md border bg-popover px-2 py-1 text-xs text-foreground shadow-[0_4px_12px_var(--shadow-color)]"
          style={{ transform: `translate(${x + 12}px, ${y + 12}px)` }}
        >
          {item.agent && <ProviderLogo agent={item.agent} className="size-3 text-muted-foreground" />}
          <span className="truncate">{item.title}</span>
        </div>
      )}
    </>
  );
}
