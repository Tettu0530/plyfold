import { describe, expect, it } from "vitest";

import { changedEntries, changedFolders, folderEntries, stateMap } from "./explorer";

const states = stateMap([
  { path: "src/a.rs", state: "modified" },
  { path: "src/new/b.rs", state: "untracked" },
  { path: "old/gone.rs", state: "deleted" },
  { path: "README.md", state: "deleted" },
]);

describe("file explorer model", () => {
  it("marks files and folders on disk, and adds what was deleted", () => {
    const top = folderEntries(
      "",
      [
        { name: "src", dir: true, ignored: false },
        { name: "target", dir: true, ignored: true },
        { name: "Cargo.toml", dir: false, ignored: false },
      ],
      states,
    );
    expect(top.map((e) => [e.name, e.dir, e.state])).toEqual([
      ["old", true, "deleted"],
      ["src", true, "modified"],
      ["target", true, null],
      ["Cargo.toml", false, null],
      ["README.md", false, "deleted"],
    ]);
    const src = folderEntries(
      "src",
      [
        { name: "a.rs", dir: false, ignored: false },
        { name: "new", dir: true, ignored: false },
      ],
      states,
    );
    expect(src.map((e) => [e.rel, e.state])).toEqual([
      ["src/new", "added"],
      ["src/a.rs", "modified"],
    ]);
  });

  it("lists only the changes, with every folder that holds one", () => {
    expect(changedEntries("", states).map((e) => e.name)).toEqual(["old", "src", "README.md"]);
    expect(changedEntries("src", states).map((e) => [e.rel, e.dir])).toEqual([
      ["src/new", true],
      ["src/a.rs", false],
    ]);
    expect([...changedFolders(states)].sort()).toEqual(["old", "src", "src/new"]);
  });
});
