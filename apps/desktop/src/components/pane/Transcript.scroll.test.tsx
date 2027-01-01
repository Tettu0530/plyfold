// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { beginTurn, emptyTranscript } from "@/state/transcript";
import { Transcript } from "./Transcript";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("offers the way to the end only while there is something to scroll", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const resized = new Set<(entries: []) => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private run: (entries: []) => void) {
        resized.add(run);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        resized.delete(this.run);
      }
    },
  );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(<Transcript items={beginTurn(emptyTranscript(), "Hello").items} info={null} streaming={false} />));
  const scroller = host.querySelector<HTMLElement>("[data-transcript-scroll]")!;
  let height = 400;
  Object.defineProperty(scroller, "clientHeight", { get: () => 400 });
  Object.defineProperty(scroller, "scrollHeight", { get: () => height });
  const up = () => act(() => void scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true })));
  const button = () => host.querySelector("[data-transcript-jump]");

  up();
  expect(button()).toBeNull();
  height = 900;
  up();
  expect(button()).not.toBeNull();
  // A block above is folded and everything fits again: no scroll event tells
  height = 400;
  act(() => [...resized].forEach((run) => run([])));
  expect(button()).toBeNull();
  act(() => root.unmount());
});
