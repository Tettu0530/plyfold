// The part of a message that is selected in a conversation, to reply to just that
import { useEffect, useState } from "react";

import { selectedSaid, type SaidSelection } from "@/lib/saidSelection";

/** A selection made by dragging handles or by keys has no end: it counts once it has not changed for this long */
const SETTLED_MS = 150;

/** What is selected of one message inside `root`; null while a mouse is still selecting, or without `on` */
export function useSaidSelection(root: HTMLElement | null, on: boolean): SaidSelection | null {
  const [selection, setSelection] = useState<SaidSelection | null>(null);
  useEffect(() => {
    if (!root || !on) return setSelection(null);
    let timer: ReturnType<typeof setTimeout>;
    let frame = 0;
    let pressed = false;
    let active = false;
    const read = () => {
      const next = pressed ? null : selectedSaid(root);
      active = next !== null;
      setSelection((cur) => (cur && next && cur.text === next.text && cur.x === next.x && cur.y === next.y ? cur : next));
    };
    const settle = () => {
      clearTimeout(timer);
      timer = setTimeout(read, SETTLED_MS);
    };
    const onScroll = () => {
      // Scrolling only repositions an existing selection; skip layout reads when nothing is selected
      if (!active || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        read();
      });
    };
    const down = (e: PointerEvent) => {
      if (e.pointerType === "mouse") pressed = true;
    };
    const up = () => {
      if (!pressed) return;
      pressed = false;
      settle();
    };
    document.addEventListener("selectionchange", settle);
    root.addEventListener("pointerdown", down);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    root.addEventListener("scroll", onScroll, { passive: true });
    // Something may be selected already, when a hidden tab is shown again
    settle();
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", settle);
      root.removeEventListener("pointerdown", down);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      root.removeEventListener("scroll", onScroll);
    };
  }, [root, on]);
  return selection;
}
