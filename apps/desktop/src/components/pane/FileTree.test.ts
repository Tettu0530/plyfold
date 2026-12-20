import { describe, expect, it } from "vitest";

import { claimDirs } from "./FileTree";

describe("FileTree claimDirs", () => {
  it("asks for each folder once while answers arrive one by one", () => {
    const want = ["", "a", "b", "c", "d"];
    const inflight = new Set<string>();
    let listed: Record<string, string[]> = {};
    let asked = claimDirs(want, "/repo", listed, inflight);
    expect(asked).toEqual(want);
    // Each answer updates the listing and the effect may run again: nothing is asked for twice
    for (const rel of want) {
      inflight.delete(`/repo\0${rel}`);
      listed = { ...listed, [rel]: [] };
      asked = asked.concat(claimDirs(want, "/repo", listed, inflight));
    }
    expect(asked).toHaveLength(want.length);
  });

  it("asks again under another base", () => {
    const inflight = new Set<string>();
    expect(claimDirs(["a"], "/one", {}, inflight)).toEqual(["a"]);
    expect(claimDirs(["a"], "/two", {}, inflight)).toEqual(["a"]);
  });
});
