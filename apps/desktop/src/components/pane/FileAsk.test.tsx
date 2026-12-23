import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { t } from "@/i18n";
import { addFileRemark, fileRemarksOf, removeFileRemark, removeFileRemarks, setFileRemarkNote } from "@/state/fileRemarks";
import { remarksPrompt } from "./FileAsk";
import { FileView } from "./FilesPane";

// Tests run in node: a small in-memory stand-in for the browser's storage
const stored = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, v),
  removeItem: (k: string) => void stored.delete(k),
  clear: () => stored.clear(),
});

const tr = (key: Parameters<typeof t>[0], params?: Parameters<typeof t>[1]) => t(key, params, "en");

const summary = (id: string) =>
  fileRemarksOf(id)
    .map((r) => `${r.intent}:${r.path}:${r.start}-${r.end}:${r.note}`)
    .join("|");

describe("file remarks", () => {
  beforeEach(() => localStorage.clear());

  it("queues, edits and removes remarks per session, and keeps them on this device", () => {
    const a = addFileRemark("s1", { path: "src/a.ts", start: 2, end: 3, excerpt: "two\nthree", intent: "explain", note: "" });
    const b = addFileRemark("s1", { path: "src/b.ts", start: 7, end: 7, excerpt: "seven", intent: "fix", note: "" });
    addFileRemark("s2", { path: "x.ts", start: 1, end: 1, excerpt: "x", intent: "review", note: "" });
    setFileRemarkNote("s1", b, "use a map");
    expect(summary("s1")).toBe("explain:src/a.ts:2-3:|fix:src/b.ts:7-7:use a map");
    expect(JSON.parse(localStorage.getItem("plyfold.fileRemarks.s1")!)).toHaveLength(2);

    removeFileRemark("s1", a);
    expect(summary("s1")).toBe("fix:src/b.ts:7-7:use a map");
    removeFileRemarks("s1", [b]);
    expect(localStorage.getItem("plyfold.fileRemarks.s1")).toBeNull();
    expect(summary("s1")).toBe("");
    expect(summary("s2")).toBe("review:x.ts:1-1:");
  });

  it("sends remarks in the diff comments' shape, with the action as the remark", () => {
    const prompt = remarksPrompt(tr, [
      { id: "1", path: "src/a.ts", start: 2, end: 3, excerpt: "two\nthree", intent: "explain", note: "" },
      { id: "2", path: "src/b.ts", start: 4, end: 4, side: "old", excerpt: "gone()", intent: "fix", note: " keep the API " },
    ]);
    expect(prompt).toContain("src/a.ts, lines 2–3\n\n    two\n    three\n\nExplain what this code does.");
    expect(prompt).toContain("src/b.ts, old lines 4\n\n    gone()\n\nFix this code.\nkeep the API");
    expect(prompt.startsWith("Handle each request below")).toBe(true);
  });
});

describe("file view line picking", () => {
  it("offers line number buttons only when the file belongs to a session", () => {
    const file = { text: "const a = 1;\nconst b = 2;\n", size: 26, truncated: false };
    const withSession = renderToStaticMarkup(<FileView path="/repo/a.ts" base="/repo" sessionId="s1" initialFile={file} />);
    expect(withSession).toContain(`aria-label="${t("pane.selectLine", { number: 2 })}"`);
    const without = renderToStaticMarkup(<FileView path="/repo/a.ts" base="/repo" initialFile={file} />);
    expect(without).not.toContain(`aria-label="${t("pane.selectLine", { number: 2 })}"`);
  });
});
