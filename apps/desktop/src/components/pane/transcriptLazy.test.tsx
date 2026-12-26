// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { beginTurn, emptyTranscript, endTurn, type TranscriptItem } from "@/state/transcript";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("holds the place of turns far from the view until they come near, and lets go of its observers", async () => {
  let near!: (el: Element, isIntersecting: boolean) => void;
  const disconnect = vi.fn();
  class Intersection {
    constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
      near = (target, isIntersecting) => callback([{ target, isIntersecting }]);
    }
    observe() {}
    unobserve() {}
    disconnect = disconnect;
  }
  vi.stubGlobal("IntersectionObserver", Intersection);
  const { Transcript } = await import("./Transcript");

  let t = emptyTranscript();
  for (let i = 0; i < 5; i++) t = endTurn(beginTurn(t, `Question ${i}`), null, "end_turn", null);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const show = (items: TranscriptItem[]) => act(async () => root.render(<Transcript items={items} info={null} streaming={false} />));
  await show(t.items);
  const turns = () => [...host.querySelectorAll<HTMLElement>("[data-key]")];
  expect(turns().map((el) => el.dataset.shown)).toEqual(["0", "0", "1", "1", "1"]);
  expect(turns()[0].style.height).toBe("400px");
  expect(host.textContent).not.toContain("Question 0");

  act(() => near(turns()[0], true));
  expect(turns().map((el) => el.dataset.shown)).toEqual(["1", "0", "1", "1", "1"]);
  expect(host.textContent).toContain("Question 0");
  act(() => near(turns()[2], false));
  expect(turns()[2].dataset.shown).toBe("0");
  // The last turn stays, wherever the view is
  act(() => near(turns()[4], false));
  expect(turns()[4].dataset.shown).toBe("1");

  act(() => root.unmount());
  expect(disconnect).toHaveBeenCalled();
  vi.unstubAllGlobals();
});
