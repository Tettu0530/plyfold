// Helpers for text fields

/**
 * Attributes for fields that take a value or a name rather than prose: no automatic capitalization, correction or
 * spell checking. WebKit applies the capitalization when an IME conversion commits, so "api" can turn into "Api"
 */
export const PLAIN_TEXT = { autoCapitalize: "off", autoCorrect: "off", spellCheck: false } as const;

/**
 * Ref callback for a rename field: focuses it and selects its text. A context menu gives focus back to the element it
 * was opened on after it closes, which takes it from a field that appeared in its place, so focus again once that has
 * happened. autoFocus alone is not enough here
 */
export function focusAndSelect(el: HTMLInputElement | null) {
  if (!el) return;
  el.focus();
  el.select();
  const again = () => {
    if (!el.isConnected || document.activeElement === el) return;
    el.focus();
    el.select();
  };
  setTimeout(again, 0);
  requestAnimationFrame(again);
}
