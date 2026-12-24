import { expect, test } from "vitest";

import { isNewer } from "./pluginVersion";

test("compares versions number by number", () => {
  expect(isNewer("0.10.0", "0.9.0")).toBe(true);
  expect(isNewer("0.9.0", "0.10.0")).toBe(false);
  expect(isNewer("1.0.0", "1.0.0")).toBe(false);
  expect(isNewer("1.0", "1.0.0")).toBe(false);
  expect(isNewer("1.0.0", "1.0.0-beta.2")).toBe(true);
  expect(isNewer("1.0.0-beta.2", "1.0.0")).toBe(false);
  expect(isNewer("1.0.0-beta.10", "1.0.0-beta.2")).toBe(true);
  expect(isNewer("0.1.0", null)).toBe(true);
});
