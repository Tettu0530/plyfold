// What the rich Markdown editor's slash menu and block handle do to the document. Loaded only with the editor.
import type { Editor, Range } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Selection, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";

import type { SlashId } from "@/lib/mdSlash";

/** Where the top-level block at `index` starts */
function startOf(doc: PmNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

/** The index of the top-level block at `pos` (a block's start, or anywhere inside it) */
export function blockIndexAt(doc: PmNode, pos: number): number {
  const index = doc.resolve(Math.max(0, Math.min(pos, doc.content.size))).index(0);
  return Math.min(index, doc.childCount - 1);
}

/** A selection at `offset` into the block starting at `start` (or the nearest place text can go) */
function selectionIn(tr: Transaction, start: number, offset: number, size: number): Selection {
  const doc = tr.doc;
  const at = start + Math.max(0, Math.min(offset, size));
  try {
    const sel = TextSelection.create(doc, at);
    if (sel.$from.parent.inlineContent) return sel;
  } catch {
    // Not a place for text: the nearest one
  }
  return Selection.near(doc.resolve(Math.min(start + 1, doc.content.size)));
}

/** Move the top-level block at `index` one place up (-1) or down (1). Null at the edge */
export function moveBlock(state: EditorState, index: number, dir: -1 | 1): Transaction | null {
  const doc = state.doc;
  const other = index + dir;
  if (index < 0 || index >= doc.childCount || other < 0 || other >= doc.childCount) return null;
  const top = Math.min(index, other);
  const from = startOf(doc, top);
  const a = doc.child(top);
  const b = doc.child(top + 1);
  const moved = doc.child(index);
  const oldStart = startOf(doc, index);
  const tr = state.tr.replaceWith(from, from + a.nodeSize + b.nodeSize, [b, a]);
  // The caret moves with the block when it was in it
  const newStart = dir === -1 ? from : from + b.nodeSize;
  const { from: selFrom } = state.selection;
  const inside = selFrom >= oldStart && selFrom <= oldStart + moved.nodeSize;
  tr.setSelection(selectionIn(tr, newStart, inside ? selFrom - oldStart : 1, moved.nodeSize));
  return tr.scrollIntoView();
}

/** Put a copy of the top-level block at `index` right after it */
export function duplicateBlock(state: EditorState, index: number): Transaction | null {
  const doc = state.doc;
  if (index < 0 || index >= doc.childCount) return null;
  const node = doc.child(index);
  const end = startOf(doc, index) + node.nodeSize;
  const tr = state.tr.insert(end, node.copy(node.content));
  tr.setSelection(selectionIn(tr, end, 1, node.nodeSize));
  return tr.scrollIntoView();
}

/** Remove the top-level block at `index` (the last one left becomes an empty paragraph) */
export function deleteBlock(state: EditorState, index: number): Transaction | null {
  const doc = state.doc;
  if (index < 0 || index >= doc.childCount) return null;
  const from = startOf(doc, index);
  const to = from + doc.child(index).nodeSize;
  const tr = doc.childCount === 1 ? state.tr.replaceWith(from, to, state.schema.nodes.paragraph.create()) : state.tr.delete(from, to);
  tr.setSelection(Selection.near(tr.doc.resolve(Math.min(from, tr.doc.content.size))));
  return tr.scrollIntoView();
}

export type BlockAction = "up" | "down" | "duplicate" | "delete";

/** The block action as a transaction on the top-level block at `index` */
export function blockAction(state: EditorState, index: number, action: BlockAction): Transaction | null {
  if (action === "up" || action === "down") return moveBlock(state, index, action === "up" ? -1 : 1);
  return action === "duplicate" ? duplicateBlock(state, index) : deleteBlock(state, index);
}

/**
 * Turn the line the slash was typed on into the picked block, removing "/query" first. The image is not here: it asks
 * for a path first (see `insertImage`)
 */
export function applySlash(editor: Editor, id: Exclude<SlashId, "image">, range: Range): boolean {
  if (id === "table") {
    // A line holding only "/query" becomes the table, rather than an empty paragraph above it
    const $from = editor.state.doc.resolve(range.from);
    const whole = $from.parent.isTextblock && range.from === $from.start() && range.to === $from.end() && $from.depth > 0;
    if (whole) {
      const start = $from.before();
      return editor
        .chain()
        .focus()
        .insertContentAt({ from: start, to: $from.after() }, emptyTable(3, 3))
        .setTextSelection(start + 4)
        .run();
    }
  }
  const chain = editor.chain().focus().deleteRange(range);
  switch (id) {
    case "h1":
    case "h2":
    case "h3":
      return chain.setNode("heading", { level: Number(id.slice(1)) }).run();
    case "bullet":
      return chain.toggleBulletList().run();
    case "ordered":
      return chain.toggleOrderedList().run();
    case "todo":
      return chain.toggleTaskList().run();
    case "code":
      return chain.setCodeBlock().run();
    case "table":
      return chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
    case "quote":
      return chain.setBlockquote().run();
    case "callout":
      return chain.wrapIn("callout", { kind: "NOTE" }).run();
    case "rule":
      return chain.setHorizontalRule().run();
  }
}

/** A table with a header row, all cells empty */
function emptyTable(rows: number, cols: number) {
  const row = (cell: string) => ({ type: "tableRow", content: Array.from({ length: cols }, () => ({ type: cell, content: [{ type: "paragraph" }] })) });
  return { type: "table", content: [row("tableHeader"), ...Array.from({ length: rows - 1 }, () => row("tableCell"))] };
}

/** An image at `pos` (where the slash was) */
export function insertImage(editor: Editor, pos: number, src: string): boolean {
  const at = Math.min(pos, editor.state.doc.content.size);
  return editor
    .chain()
    .focus()
    .insertContentAt(at, { type: "image", attrs: { src, alt: "" } })
    .run();
}
