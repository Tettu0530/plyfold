import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Fit the input's height to its content (one line by default, at most max px; scrolls inside beyond that).
 * Also refits when the input's width changes (a pane growing from zero width, or being resized), since the number of
 * wrapped lines depends on the width
 */
/** A hidden copy of the input, to read how tall its text is without touching the real one */
let mirror: HTMLTextAreaElement | null = null;
const COPIED = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariantLigatures",
  "letterSpacing",
  "lineHeight",
  "textTransform",
  "wordSpacing",
  "textIndent",
  "tabSize",
  "whiteSpace",
  "wordBreak",
  "overflowWrap",
  "paddingTop",
  "paddingBottom",
  "paddingLeft",
  "paddingRight",
] as const;

/**
 * The height the text needs (padding included). Measured on a copy: shrinking the real input to "auto" to read its
 * scrollHeight shrinks the box under the conversation for a moment, which moves the conversation's scroll position
 * on every key
 */
function textHeight(el: HTMLTextAreaElement): number {
  if (!mirror) {
    mirror = document.createElement("textarea");
    mirror.setAttribute("aria-hidden", "true");
    mirror.tabIndex = -1;
    mirror.rows = 1;
    Object.assign(mirror.style, {
      position: "fixed",
      top: "0",
      left: "-9999px",
      visibility: "hidden",
      pointerEvents: "none",
      border: "0",
      overflow: "hidden",
      height: "auto",
      boxSizing: "content-box",
    });
    document.body.appendChild(mirror);
  }
  const cs = getComputedStyle(el);
  for (const key of COPIED) mirror.style[key] = cs[key];
  // clientWidth leaves out the scrollbar, so the text wraps where it does in the real input
  mirror.style.width = `${el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)}px`;
  mirror.value = el.value;
  return mirror.scrollHeight;
}

export function useAutoGrow(value: string, max = 200) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = () => {
    const el = ref.current;
    // Not laid out (detached while a pane moves into its tab, or hidden): scrollHeight reads 0 and would collapse the input.
    // The width observer fits it once it has a width
    if (!el || el.clientWidth === 0) return;
    const scrollTop = el.scrollTop;
    const caretAtEnd = document.activeElement === el && el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
    const cs = getComputedStyle(el);
    const height = textHeight(el) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
    // WebKit rounds scrollHeight upward at fractional zoom. Allow rounding, but not another text line.
    const singleLineHeight = parseFloat(cs.lineHeight) + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    el.toggleAttribute("data-single-line", height <= singleLineHeight + 2);
    const next = `${Math.min(height, max)}px`;
    if (el.style.height !== next) el.style.height = next;
    const overflow = height > max ? "auto" : "hidden";
    if (el.style.overflowY !== overflow) el.style.overflowY = overflow;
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
