// When files are dropped on the Tauri window, hand them to the receiver under the drop point (a pane's input box).
// Tauri handles file drops itself, so HTML drop events don't work (and wouldn't give paths)
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";

import { inTauri } from "./api";
import { isWindows } from "./platform";

export interface DropTarget {
  el: () => HTMLElement | null;
  /** Files are hovering over it (true) or have left (false) */
  onOver: (over: boolean) => void;
  onDrop: (paths: string[]) => void;
}

interface DropPointEnv {
  /** OS display scale factor from the Tauri window (excludes webview zoom) */
  osScale: number | null;
  /** window.devicePixelRatio (includes zoom on WebView2, excludes it on WKWebView/WebKitGTK) */
  devicePixelRatio: number;
  /** Webview zoom factor applied via setZoom (ui_scale / 100) */
  zoom: number;
  /** True on Windows (WebView2), where devicePixelRatio already includes webview zoom */
  isWindows: boolean;
}

const targets = new Set<DropTarget>();
/** Takes dropped plugin packages, wherever they land */
let packageDrop: ((paths: string[]) => void) | null = null;
const isPackagePath = (p: string) => p.toLowerCase().endsWith(".plyfold-plugin");
let started = false;
let hovered: DropTarget | null = null;
let dropZoom = 1;
let osScale: number | null = null;

/** Keep drop coordinate conversion aligned with the webview's zoom level (ui_scale / 100) */
export function setDropZoom(factor: number) {
  dropZoom = factor > 0 ? factor : 1;
}

/** Resolve the enclosing drop container for a composer's attachment box */
export function dropScopeOf(box: HTMLElement | null): HTMLElement | null {
  if (!box) return null;
  return box.closest<HTMLElement>("[data-drop-scope]") ?? box.closest<HTMLElement>("[role='tabpanel']") ?? box.closest<HTMLElement>("[data-pane-index]") ?? box;
}

/** True when a drop target's container is mounted, interactive, and visible */
export function isDropElementActive(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el.closest("[inert]")) return false;
  if (typeof getComputedStyle === "function" && getComputedStyle(el).visibility === "hidden") return false;
  return true;
}

/** Convert Tauri's physical drop position to CSS viewport coordinates for document.elementFromPoint */
export function dropPointToCss(pos: { x: number; y: number }, env: DropPointEnv): { x: number; y: number } {
  const zoom = env.zoom > 0 ? env.zoom : 1;
  const divisor = env.osScale && env.osScale > 0 ? env.osScale * zoom : (env.devicePixelRatio > 0 ? env.devicePixelRatio : 1) * (env.isWindows ? 1 : zoom);
  return { x: pos.x / divisor, y: pos.y / divisor };
}

/**
 * Pick the active drop target containing the topmost visible element at the drop point.
 * When nested targets match, prefer the innermost container regardless of registration order.
 */
export function pickDropTarget(candidates: Iterable<DropTarget>, top: Element | null): DropTarget | null {
  if (!top) return null;
  let best: DropTarget | null = null;
  let bestEl: HTMLElement | null = null;
  for (const t of candidates) {
    const el = t.el();
    if (!isDropElementActive(el) || !el.contains(top)) continue;
    if (!bestEl || (bestEl !== el && bestEl.contains(el))) {
      best = t;
      bestEl = el;
    }
  }
  return best;
}

function hit(x: number, y: number): DropTarget | null {
  if (typeof document === "undefined" || typeof document.elementFromPoint !== "function") return null;
  return pickDropTarget(targets, document.elementFromPoint(x, y));
}

function hover(t: DropTarget | null) {
  if (t === hovered) return;
  hovered?.onOver(false);
  hovered = t;
  t?.onOver(true);
}

function start() {
  if (started || !inTauri) return;
  started = true;
  const win = getCurrentWindow();
  void win.scaleFactor().then(
    (f) => {
      if (f > 0) osScale = f;
    },
    () => {},
  );
  void win
    .onScaleChanged(({ payload }) => {
      if (payload.scaleFactor > 0) osScale = payload.scaleFactor;
    })
    .catch(() => {});
  void getCurrentWebview().onDragDropEvent((e) => {
    const p = e.payload;
    if (p.type === "leave") return hover(null);
    const { x, y } = dropPointToCss(p.position, {
      osScale,
      devicePixelRatio: window.devicePixelRatio,
      zoom: dropZoom,
      isWindows,
    });
    const t = hit(x, y);
    if (p.type === "drop") {
      hover(null);
      // A plugin package is installed, not attached
      const packages = packageDrop ? p.paths.filter(isPackagePath) : [];
      if (packages.length) {
        packageDrop?.(packages);
        const rest = p.paths.filter((x) => !isPackagePath(x));
        if (t && rest.length) t.onDrop(rest);
        return;
      }
      if (t && p.paths.length) t.onDrop(p.paths);
      return;
    }
    hover(t);
  });
}

/** Hand dropped `.plyfold-plugin` files to this function instead of the target under the drop */
export function setPackageDrop(fn: (paths: string[]) => void) {
  packageDrop = fn;
  start();
}

/** Register a receiver. Call the returned function to unregister */
export function addDropTarget(t: DropTarget): () => void {
  start();
  targets.add(t);
  return () => {
    targets.delete(t);
    if (hovered === t) hovered = null;
  };
}

/** A file dragged inside the window (from the file explorer) is over this point: light up the input under it. Pass
 * null when the drag ends or leaves */
export function hoverPathsAt(point: { x: number; y: number } | null) {
  hover(point ? hit(point.x, point.y) : null);
}

/** Hand files dragged inside the window to the input under this point; false when there is none */
export function dropPathsAt(point: { x: number; y: number }, paths: string[]): boolean {
  const t = hit(point.x, point.y);
  hover(null);
  if (!t || paths.length === 0) return false;
  t.onDrop(paths);
  return true;
}
