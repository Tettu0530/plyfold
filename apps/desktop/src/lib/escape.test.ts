import { describe, expect, it } from "vitest";

import { escapeTaken, keepFullScreen } from "./escape";

const esc = () => new Event("keydown", { cancelable: true });

describe("Esc in full screen", () => {
  it("stays usable after being marked only to keep full screen", () => {
    const e = esc();
    keepFullScreen(e);
    expect(e.defaultPrevented).toBe(true);
    expect(escapeTaken(e)).toBe(false);
  });

  it("counts as used once a menu has handled it", () => {
    const e = esc();
    e.preventDefault();
    keepFullScreen(e);
    expect(escapeTaken(e)).toBe(true);
  });
});
