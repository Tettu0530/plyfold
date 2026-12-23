// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";

const disk = { text: "a\nb\nc\nd\ne\n", n: 0 };
const hashOf = (t: string) => `h:${t}`;
vi.mock("@/lib/api", () => ({
  inTauri: true,
  api: {
    readTextFile: vi.fn(async () => ({ text: disk.text, size: disk.text.length, truncated: false, hash: hashOf(disk.text) })),
    fileHash: vi.fn(async () => hashOf(disk.text)),
    writeTextFile: vi.fn(async (_s: string, _p: string, text: string, expected: string) => {
      if (expected !== hashOf(disk.text)) return { kind: "changed", hash: hashOf(disk.text) };
      disk.text = text;
      disk.n++;
      return { kind: "written", hash: hashOf(text) };
    }),
  },
}));
vi.mock("@/lib/visibility", () => ({ useVisible: () => true }));

import { useEditableDoc, type EditableDoc } from "./useEditableDoc";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test("saves, merges and stops on conflicts", async () => {
  vi.useFakeTimers();
  let doc!: EditableDoc;
  function Probe() {
    doc = useEditableDoc("/w/a.md", "s1", "/w", true);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(doc.text).toBe("a\nb\nc\nd\ne\n");
  // Edit then wait: saved
  let mine = "A\nb\nc\nd\ne\n";
  await act(async () => doc.edit(() => mine));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1100);
  });
  expect(disk.text).toBe(mine);
  expect(disk.n).toBe(1);
  // Unedited: polls do not write
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(disk.n).toBe(1);
  // Agent changes far away while I have unsaved edits: merged
  mine = "A\nB\nc\nd\ne\n";
  await act(async () => doc.edit(() => mine));
  disk.text = "A\nb\nc\nd\nE\n";
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1100);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1100);
  });
  expect(disk.text).toBe("A\nB\nc\nd\nE\n");
  // Agent changes the same line: conflict, nothing written
  mine = "A\nX\nc\nd\nE\n";
  await act(async () => doc.edit(() => mine));
  disk.text = "A\nY\nc\nd\nE\n";
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2500);
  });
  expect(doc.conflict?.disk).toBe("A\nY\nc\nd\nE\n");
  expect(disk.text).toBe("A\nY\nc\nd\nE\n");
  expect(doc.readOnly).toBe(true);
  await act(async () => doc.overwrite());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(disk.text).toBe(mine);
  expect(doc.conflict).toBeNull();
  // Outside change with nothing unsaved: reloaded quietly
  const seq = doc.seq;
  disk.text = "fresh\n";
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1100);
  });
  expect(doc.text).toBe("fresh\n");
  expect(doc.seq).toBeGreaterThan(seq);
  await act(async () => root.unmount());
  vi.useRealTimers();
});
