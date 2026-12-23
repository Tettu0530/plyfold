import { describe, expect, it } from "vitest";

import { merge3 } from "./merge3";

const base = "a\nb\nc\nd\ne\nf\ng\n";

describe("merge3", () => {
  it("takes either side when only one changed", () => {
    expect(merge3(base, base, base.replace("c", "C"))).toBe(base.replace("c", "C"));
    expect(merge3(base, base.replace("c", "C"), base)).toBe(base.replace("c", "C"));
  });

  it("takes both changes when they are apart", () => {
    const mine = base.replace("b", "B");
    const theirs = base.replace("f", "F").replace("g\n", "g\nh\n");
    expect(merge3(base, mine, theirs)).toBe("a\nB\nc\nd\ne\nF\ng\nh\n");
  });

  it("takes an identical change once", () => {
    const both = base.replace("d", "D");
    expect(merge3(base, both, both)).toBe(both);
    expect(merge3(base, both.replace("a", "A"), both)).toBe(both.replace("a", "A"));
  });

  it("refuses changes to the same or adjacent lines", () => {
    expect(merge3(base, base.replace("c", "mine"), base.replace("c", "theirs"))).toBeNull();
    expect(merge3(base, base.replace("c", "C"), base.replace("d", "D"))).toBeNull();
    // Both insert at the same place
    expect(merge3(base, base.replace("d\n", "d\nx\n"), base.replace("d\n", "d\ny\n"))).toBeNull();
  });

  it("handles deletions and texts without a trailing newline", () => {
    expect(merge3("a\nb\nc\nd\ne", "a\nc\nd\ne", "a\nb\nc\nd\nE")).toBe("a\nc\nd\nE");
    expect(merge3("", "mine\n", "")).toBe("mine\n");
  });
});
