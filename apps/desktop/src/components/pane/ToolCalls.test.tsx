// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { t } from "@/i18n";
import type { ShellRun, ToolCall } from "@/state/transcript";
import { ShellBlock } from "./ShellBlock";
import { ToBackground, ToolCalls } from "./ToolCalls";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const call = (id: string, toolKind: string, status: string): ToolCall => ({ kind: "tool", id, title: id, toolKind, status, diffs: [] }) as unknown as ToolCall;
const tools = [call("running", "execute", "in_progress"), call("done", "execute", "completed"), call("reading", "read", "in_progress")];

function draw(send: ((id: string) => Promise<void>) | null) {
  const box = document.createElement("div");
  const root = createRoot(box);
  act(() =>
    root.render(
      <ToBackground.Provider value={send}>
        <ToolCalls tools={tools.map((tool, itemIndex) => ({ tool, itemIndex }))} />
      </ToBackground.Provider>,
    ),
  );
  act(() => box.querySelector("button")!.click());
  return { box, root, buttons: () => [...box.querySelectorAll<HTMLButtonElement>("button[aria-label]")] };
}

it("offers the background only for a running command, and only where the agent can", async () => {
  const send = vi.fn().mockRejectedValue("already ended");
  const { box, root, buttons } = draw(send);
  expect(buttons()).toHaveLength(1);
  await act(async () => buttons()[0].click());
  expect(send).toHaveBeenCalledWith("running");
  expect(box.querySelector("[role=alert]")?.textContent).toBe("already ended");
  act(() => root.unmount());

  const without = draw(null);
  expect(without.buttons()).toHaveLength(0);
  act(() => without.root.unmount());
});

it("copies the command from a tool row and from a local shell block", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const originalClipboard = navigator.clipboard;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

  const box = document.createElement("div");
  const root = createRoot(box);
  const withCommand = [
    { kind: "tool", id: "cmd", title: "Run tests", toolKind: "execute", status: "completed", command: "npm test -- --run", diffs: [] } as unknown as ToolCall,
    { kind: "tool", id: "read", title: "src/app.ts", toolKind: "read", status: "completed", command: null, diffs: [] } as unknown as ToolCall,
  ];
  const shellRun: ShellRun = {
    kind: "shell",
    run: 1,
    command: "git status -sb",
    output: "M src/app.ts",
    status: "done",
    code: 0,
    truncated: false,
  };

  try {
    act(() =>
      root.render(
        <>
          <ToolCalls tools={withCommand.map((tool, itemIndex) => ({ tool, itemIndex }))} />
          <ShellBlock item={shellRun} />
        </>,
      ),
    );
    // Expand the tool group so its rows appear
    act(() => box.querySelector("button")!.click());

    const copyButtons = [...box.querySelectorAll<HTMLButtonElement>(`button[aria-label="${t("transcript.copyCommand")}"]`)];
    expect(copyButtons).toHaveLength(2);

    await act(async () => copyButtons[0].click());
    expect(writeText).toHaveBeenNthCalledWith(1, "npm test -- --run");
    expect(copyButtons[0].getAttribute("aria-label")).toBe(t("message.copied"));

    await act(async () => copyButtons[1].click());
    expect(writeText).toHaveBeenNthCalledWith(2, "git status -sb");
    expect(copyButtons[1].getAttribute("aria-label")).toBe(t("message.copied"));
  } finally {
    act(() => root.unmount());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
  }
});
