import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { heldSelector, PaneVisibleContext, useHeldSelector } from "./visibility";

type S = { n: number };

function selectorFor(visible: boolean) {
  let selector: ((state: S) => number) | undefined;
  function Probe() {
    selector = useHeldSelector((state: S) => state.n);
    return null;
  }
  renderToStaticMarkup(
    <PaneVisibleContext.Provider value={visible}>
      <Probe />
    </PaneVisibleContext.Provider>,
  );
  return selector!;
}

describe("useHeldSelector", () => {
  it("follows the store while the tab is selected", () => {
    const select = selectorFor(true);
    expect(select({ n: 1 })).toBe(1);
    expect(select({ n: 2 })).toBe(2);
  });

  it("catches up when the same component is shown again, and holds the new value when hidden again", () => {
    // One component across renders: the held value lives in a ref
    const held: { current: { value: number } | null } = { current: null };
    const n = (state: S) => state.n;
    expect(heldSelector(true, held, n)({ n: 1 })).toBe(1);
    expect(heldSelector(false, held, n)({ n: 2 })).toBe(1);
    expect(heldSelector(true, held, n)({ n: 3 })).toBe(3);
    expect(heldSelector(false, held, n)({ n: 4 })).toBe(3);
  });

  it("keeps the first value it read while the tab is hidden", () => {
    const select = selectorFor(false);
    expect(select({ n: 1 })).toBe(1);
    expect(select({ n: 2 })).toBe(1);
  });
});
