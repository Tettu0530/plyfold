// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import type { ToolCall } from "@/state/transcript";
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
