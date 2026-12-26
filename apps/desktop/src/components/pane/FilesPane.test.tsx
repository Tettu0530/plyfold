import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { t } from "@/i18n";
import { leaves, preset } from "@/state/layout";
import { tabsAt } from "@/state/paneTabs";
import { filePaneOf, useStore } from "@/state/store";
import { FileView, isMarkdownPath, splitDisplayPath } from "./FileView";
import { sameTextFile } from "./TextView";
import { openLink } from "./Markdown";

describe("FilesPane FileView", () => {
  it("splits paths into file name and relative directory so narrow lists keep the file name visible", () => {
    expect(splitDisplayPath("/repo/apps/desktop/src/components/pane/FilesPane.tsx", "/repo")).toEqual({
      name: "FilesPane.tsx",
      dir: "apps/desktop/src/components/pane",
    });
    expect(splitDisplayPath("/repo/README.md", "/repo/")).toEqual({ name: "README.md", dir: "" });
    expect(splitDisplayPath("/Users/me/notes/todo.md", "/repo")).toEqual({ name: "todo.md", dir: "/Users/me/notes" });
    expect(splitDisplayPath("C:\\repo\\src\\app.ts", "C:\\repo")).toEqual({ name: "app.ts", dir: "src" });
  });

  it("detects Markdown extensions case-insensitively", () => {
    expect(isMarkdownPath("/repo/README.md")).toBe(true);
    expect(isMarkdownPath("/repo/NOTES.MARKDOWN")).toBe(true);
    expect(isMarkdownPath("/repo/app.ts")).toBe(false);
    expect(isMarkdownPath("/repo/photo.png")).toBe(false);
  });

  it("compares file snapshots so unchanged refreshes skip re-rendering", () => {
    const a = { text: "hello\n", size: 6, truncated: false };
    expect(sameTextFile(null, a)).toBe(false);
    expect(sameTextFile(a, { text: "hello\n", size: 6, truncated: false })).toBe(true);
    expect(sameTextFile(a, { text: "hello!\n", size: 7, truncated: false })).toBe(false);
    expect(sameTextFile(a, { text: "hello\n", size: 6, truncated: true })).toBe(false);
    expect(sameTextFile({ text: null, size: 10, truncated: false }, { text: null, size: 10, truncated: false })).toBe(true);
  });

  it("renders Markdown files in rich mode by default with a toggle to raw view and no Finder button", () => {
    const html = renderToStaticMarkup(
      <FileView path="/repo/README.md" base="/repo" initialFile={{ text: "# Hello\n\nSome **bold** text.\n", size: 28, truncated: false }} />,
    );
    expect(html).toContain("<h3");
    expect(html).toContain("Hello");
    expect(html).toContain("<strong");
    expect(html).toContain(`aria-label="${t("pane.showRaw")}"`);
    expect(html).toContain(`aria-label="${t("pane.copyPath")}"`);
    expect(html).not.toContain(`aria-label="${t("pane.revealMac")}"`);
    expect(html).not.toContain("data-line=");
  });

  it("opens Markdown files in raw mode with highlighted lines when a line target is provided", () => {
    const html = renderToStaticMarkup(
      <FileView
        path="/repo/README.md"
        base="/repo"
        line={2}
        endLine={3}
        initialFile={{ text: "# Title\nline two\nline three\nline four\n", size: 36, truncated: false }}
      />,
    );
    expect(html).toContain(`aria-label="${t("pane.showRich")}"`);
    expect(html).toContain('data-line="2" data-highlighted="true"');
    expect(html).toContain('data-line="3" data-highlighted="true"');
    expect(html).toContain('data-line="1"');
    expect(html).not.toContain('data-line="1" data-highlighted="true"');
    expect(html).toContain(":2–3");
  });

  it("renders non-Markdown files with line numbers and without the rich/raw toggle", () => {
    const html = renderToStaticMarkup(<FileView path="/repo/app.ts" base="/repo" initialFile={{ text: "const x = 1;\n", size: 13, truncated: false }} />);
    expect(html).toContain('data-line="1"');
    expect(html).toContain("const x = 1;");
    expect(html).not.toContain(`aria-label="${t("pane.showRaw")}"`);
    expect(html).not.toContain(`aria-label="${t("pane.showRich")}"`);
  });

  it("virtualizes large files and seeds the initial window around deep line targets", () => {
    const text = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`).join("\n");
    const html = renderToStaticMarkup(
      <FileView path="/repo/big.ts" base="/repo" line={1500} endLine={1502} initialFile={{ text, size: text.length, truncated: false }} />,
    );
    expect(html).toContain('data-line="1500" data-highlighted="true"');
    expect(html).toContain('data-line="1502" data-highlighted="true"');
    // Distant lines outside the virtualized window are omitted from the DOM
    expect(html).not.toContain('data-line="1"');
    expect(html).not.toContain('data-line="2000"');
    const renderedRows = (html.match(/data-line="/g) ?? []).length;
    expect(renderedRows).toBeLessThan(150);
  });
});

describe("file:// links via openLink and store.openFile", () => {
  it("opens file:// links in a side pane, reuses that pane for subsequent files, updates line jumps, and cleans up on close", () => {
    const original = useStore.getState();
    const layout = preset(1);
    useStore.setState({
      layout,
      paneCount: 1,
      panes: ["s1"],
      paneTabs: [["s1"]],
      focusedPane: 0,
      filePages: {},
    });
    try {
      openLink("file:///repo/README.md#L10-L15");
      const firstId = filePaneOf("/repo/README.md");
      let state = useStore.getState();
      expect(leaves(state.layout)).toHaveLength(2);
      expect(state.filePages[firstId]).toEqual({ path: "/repo/README.md", line: 10, endLine: 15, navSeq: 1 });
      const fileSlot = leaves(state.layout).find((slot) => tabsAt(state, slot).includes(firstId));
      expect(fileSlot).toBeDefined();
      expect(state.panes[fileSlot!]).toBe(firstId);

      // Opening a second file:// link adds a tab in the same file pane rather than splitting again
      openLink("file:///repo/src/utils.ts#L42");
      const secondId = filePaneOf("/repo/src/utils.ts");
      state = useStore.getState();
      expect(leaves(state.layout)).toHaveLength(2);
      expect(tabsAt(state, fileSlot!)).toEqual([firstId, secondId]);
      expect(state.panes[fileSlot!]).toBe(secondId);
      expect(state.filePages[secondId]).toEqual({ path: "/repo/src/utils.ts", line: 42, endLine: undefined, navSeq: 1 });

      // Re-clicking the first file updates its target line and bumps navSeq
      openLink("file:///repo/README.md#L3");
      state = useStore.getState();
      expect(state.panes[fileSlot!]).toBe(firstId);
      expect(state.filePages[firstId]).toEqual({ path: "/repo/README.md", line: 3, endLine: undefined, navSeq: 2 });

      // Closing the tab cleans up filePages
      useStore.getState().closeTab(fileSlot!, firstId);
      state = useStore.getState();
      expect(state.filePages[firstId]).toBeUndefined();
      expect(state.filePages[secondId]).toBeDefined();
    } finally {
      useStore.setState(original);
    }
  });
});

describe("FileView by file kind", () => {
  it("shows CSV as a table with its header row and a toggle to the source", () => {
    const html = renderToStaticMarkup(
      <FileView path="/repo/data.csv" base="/repo" initialFile={{ text: 'name,size\n"a, b",1\nc,2\n', size: 22, truncated: false }} />,
    );
    expect(html).toContain("<table");
    expect(html).toContain("<th");
    expect(html).toContain(">name</th>");
    expect(html).toContain(">a, b</td>");
    expect(html).toContain(`aria-label="${t("pane.showRaw")}"`);
    expect(html).not.toContain("data-line=");
  });

  it("opens a CSV on its source when jumping to a line", () => {
    const html = renderToStaticMarkup(
      <FileView path="/repo/data.csv" base="/repo" line={2} initialFile={{ text: "name,size\na,1\n", size: 14, truncated: false }} />,
    );
    expect(html).toContain('data-line="2" data-highlighted="true"');
    expect(html).toContain(`aria-label="${t("pane.showTable")}"`);
  });

  it("offers Office documents and archives to their own app without reading them", () => {
    for (const path of ["/repo/plan.docx", "/repo/sheet.xlsx", "/repo/bundle.zip"]) {
      const html = renderToStaticMarkup(<FileView path={path} base="/repo" initialFile={{ text: "should not show", size: 15, truncated: false }} />);
      expect(html).toContain(t("pane.filePreviewNone"));
      expect(html).not.toContain("should not show");
    }
  });

  it("says a file that turns out to be binary cannot be shown", () => {
    const html = renderToStaticMarkup(<FileView path="/repo/blob.dat" base="/repo" initialFile={{ text: null, size: 10, truncated: false }} />);
    expect(html).toContain(t("pane.fileBinary"));
  });
});
