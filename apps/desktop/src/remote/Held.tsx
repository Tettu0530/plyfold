// Something that opens a menu when it is held, as phones have it
import { useRef } from "react";

import { cn } from "@/lib/utils";

const HOLD_MS = 450;
const STILL = 8;

export function Held({ onHold, className, children }: { onHold: () => void; className?: string; children: React.ReactNode }) {
  const from = useRef<{ x: number; y: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** The press that follows is not one */
  const used = useRef(false);
  const drop = () => {
    clearTimeout(timer.current);
    from.current = null;
  };
  const hold = () => {
    if (used.current) return;
    drop();
    used.current = true;
    navigator.vibrate?.(10);
    onHold();
  };
  return (
    <div
      className={cn("select-none [-webkit-touch-callout:none]", className)}
      onPointerDown={(e) => {
        used.current = false;
        if (!e.isPrimary || e.pointerType === "mouse") return;
        from.current = { x: e.clientX, y: e.clientY };
        timer.current = setTimeout(hold, HOLD_MS);
      }}
      onPointerMove={(e) => {
        if (from.current && Math.hypot(e.clientX - from.current.x, e.clientY - from.current.y) > STILL) drop();
      }}
      onPointerUp={drop}
      onPointerCancel={drop}
      onContextMenu={(e) => {
        e.preventDefault();
        hold();
      }}
      onClickCapture={(e) => {
        if (!used.current) return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {children}
    </div>
  );
}
