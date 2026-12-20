// The per-item caches behind the tool group summary and the browser button's found URLs: an unchanged item is not
// scanned again when its session's transcript updates
import { describe, expect, it, vi } from "vitest";

import * as lineDiffModule from "@/lib/lineDiff";
import * as urlsModule from "@/lib/urls";
import { previewUrls } from "./paneData";
import { summarizeTools } from "./toolSummary";
import type { ToolCall } from "./transcript";

vi.mock("@/lib/lineDiff", async (actual) => {
  const mod = await actual<typeof import("@/lib/lineDiff")>();
  return { ...mod, lineDiff: vi.fn(mod.lineDiff) };
});
vi.mock("@/lib/urls", async (actual) => {
  const mod = await actual<typeof import("@/lib/urls")>();
  return { ...mod, localUrls: vi.fn(mod.localUrls) };
});

const tool = (over: Partial<ToolCall>): ToolCall => ({
  kind: "tool",
  id: "t",
  title: "",
  toolKind: "other",
  status: "completed",
  diffs: [],
  command: null,
  path: null,
  note: null,
  stream: "",
  result: "",
  exitCode: null,
  toolName: null,
  background: false,
  refs: [],
  startedAt: null,
  endedAt: null,
  ...over,
});

describe("per-item scan caches", () => {
  it("works out each diff's line counts once across summaries of a growing group", () => {
    const lineDiff = vi.mocked(lineDiffModule.lineDiff);
    lineDiff.mockClear();
    const edit = tool({ id: "a", toolKind: "edit", diffs: [{ path: "/a/main.py", oldText: "a\n", newText: "a\nb\n" }] });
    expect(summarizeTools([edit]).added).toBe(1);
    const running = tool({ id: "b", toolKind: "execute", status: "in_progress" });
    expect(summarizeTools([edit, running]).added).toBe(1);
    expect(summarizeTools([edit, { ...running, stream: "more" }]).added).toBe(1);
    expect(lineDiff).toHaveBeenCalledTimes(1);
  });

  it("scans a tool's output again only when the tool item is replaced", () => {
    const localUrls = vi.mocked(urlsModule.localUrls);
    localUrls.mockClear();
    const server = tool({ id: "a", toolKind: "execute", stream: "Local: http://localhost:5173/\n" });
    const other = tool({ id: "b", toolKind: "execute", stream: "building" });
    expect(previewUrls([server, other])).toEqual(["http://localhost:5173/"]);
    const grown = { ...other, stream: "building\nready on http://localhost:3000" };
    expect(previewUrls([server, grown])).toEqual(["http://localhost:3000", "http://localhost:5173/"]);
    expect(localUrls).toHaveBeenCalledTimes(3);
  });
});
