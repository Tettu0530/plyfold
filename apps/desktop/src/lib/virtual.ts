import { useEffect, useMemo, useState } from "react";

export interface VirtualWindow {
  start: number;
  end: number;
  topSpacer: number;
  bottomSpacer: number;
  totalHeight: number;
}

export interface VirtualRange extends VirtualWindow {
  /** Pixel offset from the top of the virtualized list for item `index`. */
  offsetOf: (index: number) => number;
  /** Pixel height of item `index`. */
  sizeOf: (index: number) => number;
  /** Whether virtualization is actively windowing items (`count > threshold`). */
  virtualized: boolean;
}

export interface VirtualOptions {
  /** The scrolling container element (pass via state ref callback so conditional mounts attach reliably). */
  scrollEl: HTMLElement | null;
  /** Total number of items in the list. */
  count: number;
  /** Uniform item height in px (used when `itemHeights` is not provided). */
  itemHeight?: number;
  /** Known per-item heights in px (same length as `count`). */
  itemHeights?: readonly number[];
  /** Extra items rendered above and below the visible viewport. */
  overscan?: number;
  /** Lists with `count <= threshold` render directly without spacers. */
  threshold?: number;
  /** Fallback viewport height (px) before `ResizeObserver` measures or during SSR/JSDOM. */
  fallbackHeight?: number;
  /** Fixed content height (px) above the list inside the same scroll container. */
  scrollMargin?: number;
  /** Optional target item index used to seed the initial window before scrollTop is set (e.g. `#L4500`). */
  initialIndex?: number;
}

/** Build prefix-sum offsets of length `heights.length + 1` where `offsets[0] = 0`. */
export function buildOffsets(heights: readonly number[]): Float64Array {
  const offsets = new Float64Array(heights.length + 1);
  let sum = 0;
  for (let i = 0; i < heights.length; i++) {
    sum += heights[i];
    offsets[i + 1] = sum;
  }
  return offsets;
}

/** Binary search for the first index `i` in `[0, count - 1]` with `offsets[i + 1] > target`. */
function findFirstAfter(offsets: Float64Array, count: number, target: number): number {
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Binary search for the first index `i` in `[lo, count]` with `offsets[i] >= target`. */
function findEndAtOrAfter(offsets: Float64Array, lo: number, count: number, target: number): number {
  let left = lo;
  let right = count;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (offsets[mid] < target) left = mid + 1;
    else right = mid;
  }
  return left;
}

/** Pure calculation of the visible slice and spacer heights for uniform or variable-height lists. */
export function computeVirtualWindow({
  count,
  scrollTop,
  viewportHeight,
  itemHeight = 20,
  offsets,
  overscan = 20,
  threshold = 80,
}: {
  count: number;
  scrollTop: number;
  viewportHeight: number;
  itemHeight?: number;
  offsets?: Float64Array | null;
  overscan?: number;
  threshold?: number;
}): VirtualWindow {
  if (count <= 0) {
    return { start: 0, end: 0, topSpacer: 0, bottomSpacer: 0, totalHeight: 0 };
  }
  const totalHeight = offsets ? offsets[count] : count * itemHeight;
  if (count <= threshold) {
    return { start: 0, end: count, topSpacer: 0, bottomSpacer: 0, totalHeight };
  }
  const top = Math.max(0, scrollTop);
  const view = Math.max(1, viewportHeight);
  if (offsets) {
    const first = top >= totalHeight ? count - 1 : findFirstAfter(offsets, count, top);
    const last = findEndAtOrAfter(offsets, first, count, top + view);
    const start = Math.max(0, first - overscan);
    const end = Math.min(count, Math.max(start + 1, last + overscan));
    return {
      start,
      end,
      topSpacer: offsets[start],
      bottomSpacer: Math.max(0, totalHeight - offsets[end]),
      totalHeight,
    };
  }
  const first = Math.min(count - 1, Math.floor(top / itemHeight));
  const visible = Math.ceil(view / itemHeight);
  const start = Math.max(0, first - overscan);
  const end = Math.min(count, Math.max(start + 1, first + visible + overscan));
  return {
    start,
    end,
    topSpacer: start * itemHeight,
    bottomSpacer: Math.max(0, (count - end) * itemHeight),
    totalHeight,
  };
}

/**
 * Spacer-based vertical virtualization hook that preserves native horizontal scrolling (`min-w-max`)
 * and natural document-order text selection for code/diff/commit lists.
 */
export function useVirtualRange({
  scrollEl,
  count,
  itemHeight = 20,
  itemHeights,
  overscan = 20,
  threshold = 80,
  fallbackHeight = 600,
  scrollMargin = 0,
  initialIndex,
}: VirtualOptions): VirtualRange {
  const offsets = useMemo(() => (itemHeights ? buildOffsets(itemHeights) : null), [itemHeights]);
  const virtualized = count > threshold;

  const [metrics, setMetrics] = useState<{ scrollTop: number; viewportHeight: number; measured: boolean }>(() => ({
    scrollTop: 0,
    viewportHeight: fallbackHeight,
    measured: false,
  }));

  useEffect(() => {
    if (!scrollEl || !virtualized) return;

    const read = () => {
      const nextTop = scrollEl.scrollTop;
      const nextHeight = scrollEl.clientHeight > 0 ? scrollEl.clientHeight : fallbackHeight;
      setMetrics((prev) =>
        prev.measured && prev.scrollTop === nextTop && prev.viewportHeight === nextHeight
          ? prev
          : { scrollTop: nextTop, viewportHeight: nextHeight, measured: true },
      );
    };

    read();

    let frame: number | null = null;
    const onScroll = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        read();
      });
    };

    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(read) : null;
    observer?.observe(scrollEl);

    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      scrollEl.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [scrollEl, virtualized, fallbackHeight]);

  const effectiveScrollTop = useMemo(() => {
    if (!metrics.measured && initialIndex != null && initialIndex > 0 && count > 0) {
      const clamped = Math.min(count - 1, Math.max(0, initialIndex));
      const itemTop = offsets ? offsets[clamped] : clamped * itemHeight;
      return Math.max(0, itemTop - fallbackHeight / 2);
    }
    return Math.max(0, metrics.scrollTop - scrollMargin);
  }, [metrics.measured, metrics.scrollTop, initialIndex, count, offsets, itemHeight, fallbackHeight, scrollMargin]);

  const windowRange = useMemo(
    () =>
      computeVirtualWindow({
        count,
        scrollTop: effectiveScrollTop,
        viewportHeight: metrics.viewportHeight,
        itemHeight,
        offsets,
        overscan,
        threshold,
      }),
    [count, effectiveScrollTop, metrics.viewportHeight, itemHeight, offsets, overscan, threshold],
  );

  const offsetOf = useMemo(
    () => (index: number) => {
      const clamped = Math.min(count, Math.max(0, index));
      return offsets ? offsets[clamped] : clamped * itemHeight;
    },
    [count, offsets, itemHeight],
  );

  const sizeOf = useMemo(
    () => (index: number) => {
      if (index < 0 || index >= count) return itemHeight;
      return offsets ? offsets[index + 1] - offsets[index] : itemHeight;
    },
    [count, offsets, itemHeight],
  );

  return { ...windowRange, offsetOf, sizeOf, virtualized };
}
