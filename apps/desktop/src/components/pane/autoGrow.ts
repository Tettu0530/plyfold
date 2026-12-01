import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Fit the input's height to its content (one line by default, at most max px; scrolls inside beyond that).
 * Also refits when the input's width changes (a pane growing from zero width, or being resized), since the number of
 * wrapped lines depends on the width
 */
export function useAutoGrow(value: string, max = 200) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = () => {
    const el = ref.current;
    // Not laid out (detached while a pane moves into its tab, or hidden): scrollHeight reads 0 and would collapse the input.
    // The width observer fits it once it has a width
    if (!el || el.clientWidth === 0) return;
    const scrollTop = el.scrollTop;
    const caretAtEnd = document.activeElement === el && el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
    el.style.height = "auto";
    const height = el.scrollHeight;
    const { lineHeight, paddingTop, paddingBottom } = getComputedStyle(el);
    // WebKit rounds scrollHeight upward at fractional zoom. Allow rounding, but not another text line.
    const singleLineHeight = parseFloat(lineHeight) + parseFloat(paddingTop) + parseFloat(paddingBottom);
    el.toggleAttribute("data-single-line", height <= singleLineHeight + 2);
    el.style.height = `${Math.min(height, max)}px`;
    el.style.overflowY = height > max ? "auto" : "hidden";
    el.scrollTop = caretAtEnd ? height : scrollTop;
  };
  useLayoutEffect(fit, [value, max]);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    // The first fit may have run before the input was attached
    fit();
    let frame = 0;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      // Refit on the next frame: changing the height inside the callback would trigger another resize in the same
      // frame (a "ResizeObserver loop" warning)
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [max]);
  return ref;
}
