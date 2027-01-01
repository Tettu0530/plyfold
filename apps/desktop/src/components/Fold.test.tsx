// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

import { Fold } from "./Fold";

let root: Root;
let host: HTMLElement;
let slides: { onfinish: (() => void) | null; cancelled: boolean }[];
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  slides = [];
  HTMLElement.prototype.animate = () => {
    const slide = { onfinish: null, cancelled: false, cancel: () => void (slide.cancelled = true) };
    slides.push(slide);
    return slide as unknown as Animation;
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});
const draw = (open: boolean) =>
  act(() =>
    root.render(
      <Fold open={open}>
        <a href="#">row</a>
      </Fold>,
    ),
  );

it("keeps its rows until it has slid shut, and does not slide when first drawn", () => {
  draw(true);
  expect(slides).toHaveLength(0);
  draw(false);
  expect(host.textContent).toBe("row");
  act(() => slides[0].onfinish!());
  expect(host.textContent).toBe("");
});

it("turns around when opened again halfway", () => {
  draw(true);
  draw(false);
  draw(true);
  expect(slides[0].cancelled).toBe(true);
  act(() => slides[1].onfinish!());
  expect(host.textContent).toBe("row");
  expect(host.querySelector("div")!.hasAttribute("inert")).toBe(false);
});
