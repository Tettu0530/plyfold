import { describe, expect, it } from "vitest";

import { combine } from "./notify";

describe("combine", () => {
  it("passes one notification through", () => {
    const one = { title: "Fix login", body: "Turn ended", session: "s1" };
    expect(combine([one])).toEqual(one);
    expect(combine([])).toBeNull();
  });

  it("lists a few and folds the rest", () => {
    const notes = ["a", "b", "c", "d", "e"].map((x) => ({ title: x, body: "Turn ended", session: `s-${x}` }));
    const one = combine(notes)!;
    expect(one.body.split("\n")).toHaveLength(4);
    expect(one.body).toContain("a");
    expect(one.body).not.toContain("d:");
    // Several sessions: a click opens the newest
    expect(one.session).toBe("s-e");
  });

  it("opens the one session they are all about", () => {
    const notes = [
      { title: "x", body: "Superweave done", session: "s1" },
      { title: "x", body: "Turn ended", session: "s1" },
    ];
    expect(combine(notes)!.session).toBe("s1");
  });
});
