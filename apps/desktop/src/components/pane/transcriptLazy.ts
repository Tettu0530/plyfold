import { createContext, useEffect, useMemo } from "react";

/**
 * Turns far from the view are not rendered: a box of the height they last had stands in for them. A long session has
 * thousands of blocks, and the browser (WebKit in particular) spends its time on all of them whenever the width changes.
 */
interface LazyApi {
  /** Calls `onNear` when the box comes within reach of the view (and again when it leaves) */
  watch(el: HTMLElement, onNear: (near: boolean) => void): () => void;
  /** The height to hold for a turn that is not rendered */
  height(key: number): number;
}
export const LazyContext = createContext<LazyApi | null>(null);
/** Whether the view follows new output, and the way it catches up with the end */
export interface Stick {
  pinned(): boolean;
  follow(): void;
}
/** How far outside the view (in px, each way) turns are kept rendered: about two screens */
const NEAR = 1500;
export const DEFAULT_HEIGHT = 400;

export const CAN_LAZY = typeof IntersectionObserver !== "undefined" && typeof ResizeObserver !== "undefined";

export function useLazyApi(root: HTMLElement | null, stick: Stick): LazyApi | null {
  const entry = useMemo(() => {
    if (!root || !CAN_LAZY) return null;
    const callbacks = new Map<Element, (near: boolean) => void>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) callbacks.get(e.target)?.(e.isIntersecting);
      },
      { root, rootMargin: `${NEAR}px 0px` },
    );
    const heights = new Map<number, number>();
    const average = () => {
      if (heights.size === 0) return DEFAULT_HEIGHT;
      let sum = 0;
      for (const h of heights.values()) sum += h;
      return Math.round(sum / heights.size);
    };
    let tuned = DEFAULT_HEIGHT;
    // The turn at the top of the view is the anchor: whatever changes height around it, after layout it is put back
    // where it was. (Adding up the changes is not enough: the browser also moves scrollTop itself when the content
    // shrinks below the view, and the two would be counted twice.) At the very end the view stays at the end instead
    let anchor: HTMLElement | null = null;
    let offset = 0;
    let markFrame = 0;
    const turnAt = (box: DOMRect, y: number) => {
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + y)?.closest<HTMLElement>("[data-key]");
      return hit && callbacks.has(hit) ? hit : null;
    };
    // When the top of the view is a gap between turns (or something laid over them), the turn under the line is found
    // by its box. Keeping an old anchor instead would hold a turn far above the view in place, and every height that
    // changes between it and the view would move what is being read
    const turnUnder = (line: number) => {
      let best: HTMLElement | null = null;
      let bestTop = -Infinity;
      for (const el of callbacks.keys() as IterableIterator<HTMLElement>) {
        const r = el.getBoundingClientRect();
        if (r.top <= line && r.top > bestTop) {
          best = el;
          bestTop = r.top;
        }
      }
      return best;
    };
    const mark = () => {
      if (markFrame) {
        cancelAnimationFrame(markFrame);
        markFrame = 0;
      }
      const box = root.getBoundingClientRect();
      const line = box.top + 8;
      const r = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
      if (!r || r.top > line || r.bottom <= line) anchor = turnAt(box, 8) ?? turnAt(box, 40) ?? turnAt(box, 90) ?? turnUnder(line);
      if (anchor?.isConnected) offset = anchor.getBoundingClientRect().top - box.top;
    };
    const scheduleMark = () => {
      if (markFrame) return;
      markFrame = requestAnimationFrame(() => {
        markFrame = 0;
        mark();
      });
    };
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const el = e.target as HTMLElement;
        const h = e.borderBoxSize?.[0]?.blockSize ?? e.contentRect.height;
        if (el.dataset.shown === "1") heights.set(Number(el.dataset.key), h);
      }
      // Turns never seen yet stand in with the average of those that were: the length of the scrollbar settles quickly
      const avg = average();
      const pendingHeights: HTMLElement[] = [];
      if (Math.abs(avg - tuned) > tuned * 0.05) {
        tuned = avg;
        for (const el of callbacks.keys() as IterableIterator<HTMLElement>) {
          if (el.dataset.shown !== "0" || heights.has(Number(el.dataset.key))) continue;
          pendingHeights.push(el);
        }
      }
      for (const el of pendingHeights) el.style.height = `${avg}px`;
      if (stick.pinned()) stick.follow();
      else if (anchor?.isConnected) {
        const moved = anchor.getBoundingClientRect().top - root.getBoundingClientRect().top - offset;
        if (Math.abs(moved) > 0.5) root.scrollTop += moved;
      }
      // While following the end the anchor is not used, and following scrolls (which schedules a mark) on each frame:
      // a streamed line then costs one mark per frame, outside this callback, instead of a layout read and hit test here
      if (stick.pinned()) scheduleMark();
      else mark();
    });
    const api: LazyApi = {
      watch(el, onNear) {
        callbacks.set(el, onNear);
        io.observe(el);
        ro.observe(el);
        return () => {
          callbacks.delete(el);
          io.unobserve(el);
          ro.unobserve(el);
        };
      },
      height(key) {
        return heights.get(key) ?? average();
      },
    };
    const dispose = () => {
      if (markFrame) {
        cancelAnimationFrame(markFrame);
        markFrame = 0;
      }
      io.disconnect();
      ro.disconnect();
      callbacks.clear();
      heights.clear();
      anchor = null;
    };
    return { api, mark, scheduleMark, dispose };
    // `stick` reads refs and keeps its identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root]);

  useEffect(() => {
    if (!entry || !root) return;
    root.addEventListener("scroll", entry.scheduleMark, { passive: true });
    entry.mark();
    return () => {
      root.removeEventListener("scroll", entry.scheduleMark);
      entry.dispose();
    };
  }, [entry, root]);

  return entry?.api ?? null;
}
