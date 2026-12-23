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
