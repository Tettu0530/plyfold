import { describe, expect, it } from "vitest";

import { shown } from "./useNow";

describe("useNow's display steps", () => {
  it("changes every tenth of a second under a minute, and every second after", () => {
    expect(shown(1_050, 0)).not.toBe(shown(1_150, 0));
    expect(shown(61_100, 0)).toBe(shown(61_900, 0));
    expect(shown(61_900, 0)).not.toBe(shown(62_000, 0));
  });
});
