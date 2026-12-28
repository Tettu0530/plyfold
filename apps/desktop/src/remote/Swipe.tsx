// A row of a list as phones have them: pulled to the left it shows what can be done with it, and held it opens a menu.
// Neither can be seen, so everything they do is also in the menu of the session's own page
import type { LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";

export interface SwipeAction {
  Icon: LucideIcon;
  label: string;
  /** What fits under the icon, when the label does not */
  short?: string;
  danger?: boolean;
  run: () => void;
}

const WIDTH = 76;
const HOLD_MS = 450;
/** A finger is never quite still */
const STILL = 8;
/** Pixels in a millisecond: a flick opens or closes it however short */
const FLICK = 0.4;

/** Closes the row that is open: there is one at a time */
let closeOpen: (() => void) | null = null;

export function Swipe({
  actions,
  onHold,
  className,
  children,
}: {
  actions: SwipeAction[];
  onHold?: () => void;
  className?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const front = useRef<HTMLDivElement>(null);
  const finger = useRef<{ x: number; y: number; at: number; base: number; sideways: boolean } | null>(null);
  /** The finger did something else than press, so the press that follows is not one */
  const used = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const all = WIDTH * actions.length;

  const place = (x: number, slide: boolean) => {
    const el = front.current;
    if (!el) return;
    el.style.transition = slide ? "transform 180ms ease-out" : "none";
    el.style.transform = x ? `translateX(${x}px)` : "";
  };
  const close = useRef(() => {
    place(0, true);
    setOpen(false);
  }).current;
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (closeOpen === close) closeOpen = null;
    },
    [close],
  );
  const settle = (wide: boolean) => {
    place(wide ? -all : 0, true);
    setOpen(wide);
    if (wide) closeOpen = close;
    else if (closeOpen === close) closeOpen = null;
  };
  const hold = () => {
    clearTimeout(timer.current);
    if (used.current || !onHold) return;
    used.current = true;
    finger.current = null;
    navigator.vibrate?.(10);
    onHold();
  };

  return (
    // Clip, not hidden: a box that could scroll ends what touch-action forbids, and the browser would take the finger
    <div
      className={cn("relative touch-pan-y overflow-clip rounded-lg [-webkit-touch-callout:none] select-none **:touch-pan-y", className)}
      onPointerDown={(e) => {
        if (!e.isPrimary) return;
        used.current = false;
        if (closeOpen && closeOpen !== close) {
          closeOpen();
          closeOpen = null;
        }
        // On what lies under the row
        if (open && !front.current?.contains(e.target as Node)) return;
        finger.current = { x: e.clientX, y: e.clientY, at: e.timeStamp, base: open ? -all : 0, sideways: false };
        if (e.pointerType !== "mouse" && !open) timer.current = setTimeout(hold, HOLD_MS);
      }}
      onPointerMove={(e) => {
        const from = finger.current;
        if (!from || !e.isPrimary) return;
        const x = e.clientX - from.x;
        const y = e.clientY - from.y;
        if (!from.sideways) {
          if (Math.hypot(x, y) < STILL) return;
          clearTimeout(timer.current);
          if (!all || Math.abs(x) <= Math.abs(y) || e.pointerType === "mouse") {
            finger.current = null;
            return;
          }
          from.sideways = true;
          used.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
        }
        // A little further than it opens, then no more
        place(Math.min(0, Math.max(-all - 24, from.base + x)), false);
      }}
      onPointerUp={(e) => {
        clearTimeout(timer.current);
        const from = finger.current;
        finger.current = null;
        if (!from?.sideways) return;
        const x = e.clientX - from.x;
        const speed = x / Math.max(1, e.timeStamp - from.at);
        settle(speed < -FLICK || (speed < FLICK && from.base + x < -all / 2));
      }}
      onPointerCancel={() => {
        clearTimeout(timer.current);
        if (finger.current?.sideways) settle(open);
        finger.current = null;
      }}
      onContextMenu={(e) => {
        // Android says so itself for a held finger, and a mouse has its other button
        if (!onHold) return;
        e.preventDefault();
        hold();
      }}
      onClickCapture={(e) => {
        const onFront = front.current?.contains(e.target as Node);
        if (used.current || (open && onFront)) {
          e.preventDefault();
          e.stopPropagation();
          if (open && !used.current) settle(false);
          used.current = false;
        }
      }}
    >
      <div className="absolute inset-y-0 right-0 flex" inert={!open}>
        {actions.map(({ Icon, label, short, danger, run }) => (
          <button
            key={label}
            type="button"
            aria-label={label}
            style={{ width: WIDTH }}
            onClick={() => {
              settle(false);
              run();
            }}
            className={cn("flex flex-col items-center justify-center gap-1 bg-accent px-1 text-xs", danger && "bg-error/15 text-error")}
          >
            <Icon className="size-[18px]" aria-hidden />
            <span className="line-clamp-2 max-w-full leading-tight">{short ?? label}</span>
          </button>
        ))}
      </div>
      <div ref={front} className="relative bg-sidebar">
        {children}
      </div>
    </div>
  );
}
