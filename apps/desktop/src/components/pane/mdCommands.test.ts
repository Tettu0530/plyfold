import { getSchema } from "@tiptap/core";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";

import { loadBody, saveBody, type MdNode } from "@/lib/mdBlocks";
import { blockAction, blockIndexAt, deleteBlock, duplicateBlock, moveBlock } from "./mdCommands";
import { mdCodec, mdExtensions } from "./mdSchema";

const extensions = mdExtensions();
const schema = getSchema(extensions);
const codec = mdCodec(extensions);

const BODY = "# One\r\n\r\n* two\r\n*  spaced\r\n\r\n| three |\r\n|:--|\r\n| x |\r\n\r\nFour  \r\nlines\r\n";

function stateOf(body: string) {
  const doc = loadBody(codec, body);
  const state = EditorState.create({ schema, doc: schema.nodeFromJSON({ type: "doc", content: doc.nodes }) });
  return { doc, state };
}
const nodesOf = (s: EditorState) => (s.doc.toJSON() as { content: MdNode[] }).content;
const types = (s: EditorState) => nodesOf(s).map((n) => n.type);

describe("block commands", () => {
  it("finds the top-level block at a position", () => {
    const { state } = stateOf(BODY);
    expect(blockIndexAt(state.doc, 0)).toBe(0);
    expect(blockIndexAt(state.doc, state.doc.child(0).nodeSize)).toBe(1);
    expect(blockIndexAt(state.doc, state.doc.content.size)).toBe(3);
  });

  it("moves a block up and down, not past the edges", () => {
    const { state } = stateOf(BODY);
    expect(moveBlock(state, 0, -1)).toBeNull();
    expect(moveBlock(state, 3, 1)).toBeNull();
    const down = state.apply(moveBlock(state, 0, 1)!);
    expect(types(down)).toEqual(["bulletList", "heading", "table", "paragraph"]);
    const up = state.apply(moveBlock(state, 2, -1)!);
    expect(types(up)).toEqual(["heading", "table", "bulletList", "paragraph"]);
  });

  it("keeps the caret in the block it moved", () => {
    const { state } = stateOf(BODY);
    // In "One", after the "O"
    const at = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2)));
    const moved = at.apply(moveBlock(at, 0, 1)!);
    const { $from } = moved.selection;
    expect($from.parent.type.name).toBe("heading");
    expect($from.parentOffset).toBe(1);
  });

  it("duplicates and deletes blocks; the last one left becomes an empty paragraph", () => {
    const { state } = stateOf(BODY);
    expect(types(state.apply(duplicateBlock(state, 2)!))).toEqual(["heading", "bulletList", "table", "table", "paragraph"]);
    expect(types(state.apply(deleteBlock(state, 1)!))).toEqual(["heading", "table", "paragraph"]);
    const single = stateOf("# Only\n").state;
    const empty = single.apply(deleteBlock(single, 0)!);
    expect(nodesOf(empty)).toEqual([{ type: "paragraph" }]);
    expect(blockAction(state, 9, "delete")).toBeNull();
  });

  it("saves moved, duplicated and kept blocks as their exact source", () => {
    const { doc, state } = stateOf(BODY);
    const blocks = ["# One\r\n\r\n", "* two\r\n*  spaced\r\n\r\n", "| three |\r\n|:--|\r\n| x |\r\n\r\n", "Four  \r\nlines\r\n"];
    const moved = state.apply(moveBlock(state, 2, -1)!);
    expect(saveBody(codec, doc, nodesOf(moved))).toBe([blocks[0], blocks[2], blocks[1], blocks[3]].join(""));
    const copied = state.apply(duplicateBlock(state, 1)!);
    expect(saveBody(codec, doc, nodesOf(copied))).toBe([blocks[0], blocks[1], blocks[1], blocks[2], blocks[3]].join(""));
    const removed = state.apply(deleteBlock(state, 1)!);
    expect(saveBody(codec, doc, nodesOf(removed))).toBe([blocks[0], blocks[2], blocks[3]].join(""));
    // The last block moved up: its source, then the blank line the file had after that place
    const last = state.apply(moveBlock(state, 3, -1)!);
    expect(saveBody(codec, doc, nodesOf(last))).toBe([blocks[0], blocks[1], "Four  \r\nlines\r\n\r\n", "| three |\r\n|:--|\r\n| x |\r\n"].join(""));
  });
});
