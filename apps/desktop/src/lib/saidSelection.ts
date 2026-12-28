// Which part of a message is selected. A message's text is marked with `data-said`

export interface SaidSelection {
  text: string;
  /** The middle of its first edge, in the window */
  x: number;
  y: number;
  bottom: number;
}

const saidAt = (node: Node | null) => (node instanceof Element ? node : node?.parentElement)?.closest("[data-said]") ?? null;

/** The selection, when it lies in one message inside `root` */
export function selectedSaid(root: HTMLElement): SaidSelection | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const said = saidAt(range.startContainer);
  if (!said || !root.contains(said)) return null;
  // Three clicks select up to the start of what comes after the message
  if (saidAt(range.endContainer) !== said && range.endOffset !== 0) return null;
  const text = selection.toString().trim();
  if (!text) return null;
  const { left, width, top, bottom } = range.getBoundingClientRect();
  return { text, x: left + width / 2, y: top, bottom };
}
