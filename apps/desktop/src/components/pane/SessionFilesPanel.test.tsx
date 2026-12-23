// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, test, vi } from "vitest";

import type { SessionRecord } from "@/lib/types";

const picks = vi.hoisted(() => ({ onPick: null as null | ((rel: string, state: null, line?: number) => void) }));
vi.mock("./FileExplorer", () => ({
  STATE_MARK: {},
  FileExplorer: (p: { base: string; onPick: typeof picks.onPick }) => {
    picks.onPick = p.onPick;
    return <div data-explorer={p.base} />;
  },
}));

import { useStore } from "@/state/store";
import { FilesPane, SessionFilesPanel } from "./FilesPane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  useStore.setState({ records: { s1: { id: "s1", title: "One", repo_path: "/repo", worktree_path: "/wt" } as SessionRecord } });
});

test.each([
  ["the side panel", <SessionFilesPanel key="panel" sessionId="s1" />],
  ["the Files pane", <FilesPane key="pane" index={0} id="files:s1" />],
])("%s shows the explorer and opens a search hit at its line", async (_name, view) => {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(view));
  expect(host.querySelector('[data-explorer="/wt"]')).not.toBeNull();

  await act(async () => picks.onPick!("src/a.ts", null, 42));
  expect(host.textContent).toContain("a.ts");
  expect(host.textContent).toContain(":42");
  await act(async () => root.unmount());
});
