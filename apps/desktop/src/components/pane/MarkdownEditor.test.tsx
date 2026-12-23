// @vitest-environment happy-dom
import type { Editor } from "@tiptap/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";

import MarkdownEditor from "./MarkdownEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEXT = "---\ntitle: x\n---\n# Hi\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [ ] task\n\nPara\n";

let root: ReturnType<typeof createRoot> | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

function mount() {
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  const state: { read: (() => string) | null } = { read: null };
  const render = (text: string, seq: number, readOnly = false) =>
    root!.render(<MarkdownEditor text={text} seq={seq} readOnly={readOnly} dir="/w" onEdit={(r) => (state.read = r)} onBlur={() => {}} />);
  const editor = () => (el.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
  return { el, state, render, editor };
}

it("saves only the edited block, keeping the front matter and the other blocks as written", async () => {
  const m = mount();
  await act(async () => m.render(TEXT, 1));
  expect(m.el.querySelector("table")).not.toBeNull();
  expect(m.state.read).toBeNull();
  await act(async () => {
    const view = m.editor().view;
    view.dispatch(view.state.tr.insertText("!", 2));
  });
  expect(m.state.read?.()).toBe(TEXT.replace("# Hi", "# H!i"));
  // Undone: the file as it was
  await act(async () => {
    m.editor().commands.undo();
  });
  expect(m.state.read?.()).toBe(TEXT);
});

it("takes up text replaced from outside, and holds edits while read-only", async () => {
  const m = mount();
  await act(async () => m.render(TEXT, 1));
  await act(async () => m.render("# Changed\n", 2));
  expect(m.el.textContent).toContain("Changed");
  expect(m.state.read).toBeNull();
  await act(async () => m.render("# Changed\n", 2, true));
  expect(m.el.querySelector(".ProseMirror")?.getAttribute("contenteditable")).toBe("false");
});

const LINES = "# Hi\r\n\r\n* one\r\n*  two\r\n\r\nPara\r\n";

/** A new empty paragraph at the end, with `text` typed into it */
async function typeAtEnd(m: ReturnType<typeof mount>, text: string) {
  await act(async () => {
    const editor = m.editor();
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.commands.splitBlock();
    const view = editor.view;
    view.dispatch(view.state.tr.insertText(text));
  });
}

async function press(m: ReturnType<typeof mount>, init: KeyboardEventInit) {
  await act(async () => {
    m.editor().view.dom.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
}

const options = () => [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent);

it("opens the slash menu, filters it as you type, and inserts the picked block", async () => {
  const m = mount();
  await act(async () => m.render(LINES, 1));
  await typeAtEnd(m, "/ta");
  expect(options()).toEqual(["To-do list", "Table", "Callout"]);
  await press(m, { key: "ArrowDown" });
  expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toBe("Table");
  await press(m, { key: "Enter" });
  expect(options()).toEqual([]);
  expect(m.editor().state.doc.lastChild?.type.name).toBe("table");
  // The blocks before it keep their source, CRLF included
  expect(m.state.read?.()).toBe(
    "# Hi\r\n\r\n* one\r\n*  two\r\n\r\nPara\r\n\r\n|     |     |     |\r\n| --- | --- | --- |\r\n|     |     |     |\r\n|     |     |     |\r\n",
  );
  // The caret is in the first cell
  expect(m.editor().state.selection.$from.parent.type.name).toBe("paragraph");
  expect(m.editor().state.selection.$from.node(-1).type.name).toBe("tableHeader");
});

it("does not pick with the Enter that commits an IME conversion", async () => {
  const m = mount();
  await act(async () => m.render(LINES, 1));
  await typeAtEnd(m, "/みだし");
  expect(options()).toEqual(["Heading 1", "Heading 2", "Heading 3"]);
  // WebKit sends the committing Enter after compositionend, as key code 229
  await press(m, { key: "Enter", keyCode: 229 });
  expect(m.editor().state.doc.content.lastChild?.type.name).not.toBe("heading");
  expect(m.state.read?.()).not.toContain("\r\n# ");
});

it("puts a divider in place of the slash line", async () => {
  const m = mount();
  await act(async () => m.render("Para\n", 1));
  await typeAtEnd(m, "/hr");
  await press(m, { key: "Enter" });
  expect(m.state.read?.()).toBe("Para\n\n---\n");
});

it("closes the slash menu with esc", async () => {
  const m = mount();
  await act(async () => m.render(LINES, 1));
  await typeAtEnd(m, "/");
  expect(options().length).toBe(12);
  await press(m, { key: "Escape" });
  expect(options()).toEqual([]);
});

it("turns the line into a callout written as a GitHub alert", async () => {
  const m = mount();
  await act(async () => m.render("Para\n", 1));
  await typeAtEnd(m, "/callout");
  await press(m, { key: "Enter" });
  expect(m.el.querySelector(".md-callout")).not.toBeNull();
  await act(async () => {
    const view = m.editor().view;
    view.dispatch(view.state.tr.insertText("Read me"));
  });
  expect(m.state.read?.()).toBe("Para\n\n> [!NOTE]\n> Read me\n");
});

it("moves the block with the caret by keyboard, keeping both blocks' source", async () => {
  const m = mount();
  await act(async () => m.render(LINES, 1));
  await act(async () => {
    const editor = m.editor();
    editor.commands.setTextSelection(editor.state.doc.content.size - 2);
    editor.commands.keyboardShortcut("Mod-Shift-ArrowUp");
  });
  expect(m.state.read?.()).toBe("# Hi\r\n\r\nPara\r\n\r\n* one\r\n*  two\r\n");
});
