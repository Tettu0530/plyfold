import { expect, it } from "vitest";

import { keyBytes, sameKey } from "./push";

it("reads the computer's key and tells it from another", () => {
  const key = keyBytes("BP-_AQ");
  expect([...key]).toEqual([4, 255, 191, 1]);
  expect(sameKey(new Uint8Array([4, 255, 191, 1]).buffer, key)).toBe(true);
  expect(sameKey(new Uint8Array([4, 255, 191, 2]).buffer, key)).toBe(false);
  expect(sameKey(null, key)).toBe(false);
});
