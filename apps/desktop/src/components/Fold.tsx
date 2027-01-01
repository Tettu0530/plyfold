// What a header folds away, opening and closing with a short slide
import { useLayoutEffect, useRef, useState } from "react";

import { useReducedMotion } from "@/lib/reducedMotion";

const FOLD_MS = 180;
const EASING = "cubic-bezier(0.2, 0, 0, 1)";

/** The children are gone while it is closed, once it has slid shut */
export function Fold({ open, className, style, children }: { open: boolean; className?: string; style?: React.CSSProperties; children: React.ReactNode }) {
  const still = useReducedMotion();
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(open);
  const was = useRef(open);
  const running = useRef<Animation | null>(null);
  if (open && !shown) setShown(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (was.current === open || !el) return;
    was.current = open;
    // From where it is now, when it is turned around halfway
    const from = running.current ? el.getBoundingClientRect().height : open ? 0 : el.scrollHeight;
    const fade = running.current ? Number(getComputedStyle(el).opacity) : open ? 0 : 1;
    running.current?.cancel();
    running.current = null;
    if (still || !el.animate) {
      if (!open) setShown(false);
      return;
    }
    el.style.overflow = "hidden";
    const slide = el.animate(
      [
        { height: `${from}px`, opacity: fade },
        { height: `${open ? el.scrollHeight : 0}px`, opacity: open ? 1 : 0 },
      ],
      { duration: FOLD_MS, easing: EASING, fill: open ? "none" : "forwards" },
    );
    running.current = slide;
    slide.onfinish = () => {
      running.current = null;
      el.style.overflow = "";
      if (!open) setShown(false);
    };
  }, [open, still]);
  if (!shown) return null;
  return (
    <div ref={ref} inert={!open} className={className} style={style}>
      {children}
    </div>
  );
}
