import { describe, expect, it } from "vitest";
import { unmergedBranches } from "./branches";

describe("unmergedBranches", () => {
  it("keeps only branches with commits of their own, most commits first", () => {
    const list = [
      { id: "a", branch: "plyfold/a", commits: 0, against: "main" },
      { id: "b", branch: "plyfold/b", commits: 2, against: "main" },
      { id: "c", branch: "plyfold/c", commits: 5, against: "origin/plyfold/c" },
      { id: "d", branch: "plyfold/d", commits: 2, against: "main" },
    ];
    expect(unmergedBranches(list).map((b) => b.id)).toEqual(["c", "b", "d"]);
  });

  it("returns nothing when every branch is merged", () => {
    expect(unmergedBranches([{ branch: "plyfold/a", commits: 0, against: "main" }])).toEqual([]);
  });
});
