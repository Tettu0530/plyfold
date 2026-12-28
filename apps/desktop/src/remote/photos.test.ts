// @vitest-environment happy-dom
import { expect, it } from "vitest";

import { fit } from "./photos";

it("makes a large photo smaller and leaves a small one alone", () => {
  expect(fit(4032, 3024)).toEqual([1600, 1200]);
  expect(fit(3024, 4032)).toEqual([1200, 1600]);
  expect(fit(800, 600)).toEqual([800, 600]);
  expect(fit(20000, 3)).toEqual([1600, 1]);
});
