import { describe, expect, it } from "vitest";

import { chosenBase, filterBranches } from "./startBranchParts";
import type { StartBranches } from "./types";

const branches: StartBranches = {
  default: "origin/main",
  current: "feature",
  local: ["feature", "main", "plyfold/fix-login-a1b2c3"],
  remote: ["origin/feature", "origin/main", "origin/release"],
  fetched: true,
};

describe("start branches", () => {
  it("uses the picked branch, else the default", () => {
    expect(chosenBase(branches, null)).toBe("origin/main");
    expect(chosenBase(branches, "feature")).toBe("feature");
    expect(chosenBase(null, undefined)).toBeNull();
    expect(chosenBase({ ...branches, default: null }, null)).toBeNull();
  });

  it("filters by every word and puts the default first", () => {
    expect(filterBranches(branches, "")).toEqual({
      local: ["feature", "main", "plyfold/fix-login-a1b2c3"],
      remote: ["origin/main", "origin/feature", "origin/release"],
    });
    expect(filterBranches(branches, "ORIGIN re")).toEqual({ local: [], remote: ["origin/feature", "origin/release"] });
    expect(filterBranches(branches, "fix login")).toEqual({ local: ["plyfold/fix-login-a1b2c3"], remote: [] });
  });
});
