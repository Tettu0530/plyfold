// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { PaneVisibleContext } from "@/lib/visibility";
import type { TranscriptItem } from "@/state/transcript";
import { Transcript } from "./Transcript";
import { useSaidSelection } from "./useSaidSelection";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let mounted: ReturnType<typeof createRoot> | null = null;

beforeEach(() => {
  // Happy-DOM rejects Animation.finished on cancel() during unmount; stub animate cleanly
  vi.spyOn(Element.prototype, "animate").mockImplementation(() => ({ cancel() {}, currentTime: 0 }) as unknown as Animation);
});

afterEach(() => {
  act(() => mounted?.unmount());
  mounted = null;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

it("skips layout reads while streaming with no selection and cleans up pointer listeners", () => {
  let activePointerCancel = 0;
  const origAdd = window.addEventListener.bind(window);
  const origRemove = window.removeEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((type, listener, opts) => {
    if (type === "pointercancel") activePointerCancel++;
    return origAdd(type, listener, opts);
  });
  vi.spyOn(window, "removeEventListener").mockImplementation((type, listener, opts) => {
    if (type === "pointercancel") activePointerCancel--;
    return origRemove(type, listener, opts);
  });

  container = document.createElement("div");
  document.body.appendChild(container);
  mounted = createRoot(container);
  const onReply = () => {};
  const renderItems = (items: TranscriptItem[]) => {
    act(() => {
      mounted!.render(
        <PaneVisibleContext.Provider value={true}>
          <Transcript items={items} info={null} streaming onReply={onReply} />
        </PaneVisibleContext.Provider>,
      );
    });
  };

  renderItems([{ kind: "agent", text: "Hello" }]);
  const scroller = container.querySelector<HTMLElement>("[data-transcript-scroll]")!;
  const rectSpy = vi.spyOn(scroller, "getBoundingClientRect");

  for (let i = 0; i < 20; i++) {
    renderItems([{ kind: "agent", text: `Hello ${i}` }]);
  }
  expect(rectSpy).toHaveBeenCalledTimes(0);

  const baselineCancel = activePointerCancel;
  for (let i = 0; i < 20; i++) {
    act(() => {
      scroller.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
      window.dispatchEvent(new PointerEvent("pointerup", { pointerType: "mouse" }));
    });
  }
  expect(activePointerCancel).toBe(baselineCancel);
});

it("detaches selectionchange listeners when a transcript tab is hidden", () => {
  let selectionListeners = 0;
  const origAdd = document.addEventListener.bind(document);
  const origRemove = document.removeEventListener.bind(document);
  vi.spyOn(document, "addEventListener").mockImplementation((type, listener, opts) => {
    if (type === "selectionchange") selectionListeners++;
    return origAdd(type, listener, opts);
  });
  vi.spyOn(document, "removeEventListener").mockImplementation((type, listener, opts) => {
    if (type === "selectionchange") selectionListeners--;
    return origRemove(type, listener, opts);
  });

  container = document.createElement("div");
  document.body.appendChild(container);
  mounted = createRoot(container);
  const onReply = () => {};
  act(() => {
    mounted!.render(
      <>
        <PaneVisibleContext.Provider value={true}>
          <Transcript items={[{ kind: "agent", text: "Visible" }]} info={null} streaming={false} onReply={onReply} />
        </PaneVisibleContext.Provider>
        <PaneVisibleContext.Provider value={false}>
          <Transcript items={[{ kind: "agent", text: "Hidden 1" }]} info={null} streaming={false} onReply={onReply} />
        </PaneVisibleContext.Provider>
        <PaneVisibleContext.Provider value={false}>
          <Transcript items={[{ kind: "agent", text: "Hidden 2" }]} info={null} streaming={false} onReply={onReply} />
        </PaneVisibleContext.Provider>
      </>,
    );
  });
  expect(selectionListeners).toBe(1);
});

it("finds what is still selected when the tab is shown again", () => {
  vi.useFakeTimers();
  const said = document.createElement("div");
  said.innerHTML = "<p data-said>Hello there</p>";
  document.body.appendChild(said);
  const seen: (string | undefined)[] = [];
  function Reader({ on }: { on: boolean }) {
    seen.push(useSaidSelection(said, on)?.text);
    return null;
  }
  container = document.createElement("div");
  mounted = createRoot(container);
  const show = (on: boolean) => {
    act(() => mounted!.render(<Reader on={on} />));
    act(() => void vi.advanceTimersByTime(200));
    return seen.at(-1);
  };
  try {
    document.getSelection()!.selectAllChildren(said.firstElementChild!);
    expect(show(true)).toBe("Hello there");
    expect(show(false)).toBeUndefined();
    expect(show(true)).toBe("Hello there");
  } finally {
    document.getSelection()!.removeAllRanges();
    said.remove();
    vi.useRealTimers();
  }
});
