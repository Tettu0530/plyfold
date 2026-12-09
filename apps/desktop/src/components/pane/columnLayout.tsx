// Shared pane column layout helpers extracted from GitPane so GitPane can be code-split cleanly.
import { useLayoutEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import { cn } from "@/lib/utils";

/** Below this pane width two-column panes switch to a single column */
export const NARROW_PX = 720;

const COLUMN_DEFAULT = 340;
const COLUMN_MIN = 260;
const COLUMN_KEY = "plyfold.gitColumnWidth";
const clampColumn = (w: number) => Math.round(Math.min(Math.max(w, COLUMN_MIN), Math.max(COLUMN_MIN, window.innerWidth * 0.6)));

export function useWidth(ref: React.RefObject<HTMLElement | null>) {
  const [w, setW] = useState(1000);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    setW(el.clientWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

/** The left column's width, remembered on this machine (a viewer convenience, so local storage is enough) */
export function useColumnWidth(key = COLUMN_KEY): [number, (w: number) => void] {
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [w, setW] = useState(() => {
    try {
      const v = Number(localStorage.getItem(key));
      return v > 0 ? clampColumn(v) : COLUMN_DEFAULT;
    } catch {
      return COLUMN_DEFAULT;
    }
  });
  const set = (v: number) => {
    const c = clampColumn(v);
    setW(c);
    // A drag reports many widths; write only the last one, once it settles
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      try {
        localStorage.setItem(key, String(c));
      } catch {
        // Not remembered, still applied
      }
    }, 200);
  };
  return [w, set];
}

/**
 * A column's edge: drag to resize, double-click or Enter for the default width, arrow keys to nudge. `edge` is the
 * side of the column it sits on: "right" for a column at the left of a pane, "left" for one at its right
 */
export function ColumnResizer({
  width,
  onChange,
  edge = "right",
  min = COLUMN_MIN,
  onReset,
  onActiveChange,
}: {
  width: number;
  onChange: (w: number) => void;
  edge?: "left" | "right";
  min?: number;
  /** What double-click and Enter do (the default: the default width) */
  onReset?: () => void;
  /** Told when a drag starts and ends (a caller that animates the width should not while dragging) */
  onActiveChange?: (active: boolean) => void;
}) {
  const t = useT();
  const drag = useRef<{ origin: number } | null>(null);
  const frame = useRef<number | null>(null);
  const pending = useRef<number | null>(null);
  const [active, setActive] = useState(false);
  const end = () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    if (drag.current && pending.current !== null) onChange(pending.current);
    pending.current = null;
    drag.current = null;
    document.body.classList.remove("resizing");
    setActive(false);
    onActiveChange?.(false);
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("diff.resizeColumn")}
      aria-valuenow={width}
      aria-valuemin={min}
      title={t("diff.resizeColumnHint")}
      tabIndex={0}
      onPointerDown={(e) => {
        e.preventDefault();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic events have no capturable pointer
        }
        const box = e.currentTarget.parentElement?.getBoundingClientRect();
        drag.current = { origin: (edge === "right" ? box?.left : box?.right) ?? 0 };
        document.body.classList.add("resizing");
        setActive(true);
        onActiveChange?.(true);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        // At most one layout per frame, however fast the pointer reports
        pending.current = edge === "right" ? e.clientX - d.origin : d.origin - e.clientX;
        if (frame.current !== null) return;
        frame.current = requestAnimationFrame(() => {
          frame.current = null;
          if (pending.current !== null) onChange(pending.current);
          pending.current = null;
        });
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => (onReset ? onReset() : onChange(COLUMN_DEFAULT))}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 8;
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          // Dragging the right edge to the right widens the column; the left edge widens it to the left
          const grow = (e.key === "ArrowRight") === (edge === "right");
          onChange(width + (grow ? step : -step));
        } else if (e.key === "Enter") {
          if (onReset) onReset();
          else onChange(COLUMN_DEFAULT);
        }
      }}
      className={cn("group absolute top-0 bottom-0 z-10 flex w-2 cursor-col-resize justify-center outline-none", edge === "right" ? "-right-1" : "-left-1")}
    >
      <span
        aria-hidden
        className={cn(
          "h-full w-0.5 bg-foreground/25 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100",
          active && "opacity-100",
        )}
      />
    </div>
  );
}
