import { describe, expect, it } from "vitest";
import { commitGraph } from "./commitGraph";

describe("commit graph", () => {
  it("connects both sides of a merge to their common ancestor", () => {
    const graph = commitGraph(
      [
        { sha: "merge", parents: ["main", "topic"] },
        { sha: "topic", parents: ["root"] },
        { sha: "main", parents: ["root"] },
        { sha: "root", parents: [] },
      ],
      "merge",
    );
    expect(graph.width).toBe(2);
    expect(graph.rows[0].edges).toEqual([
      { from: 0, to: 0, part: "below", primary: true },
      { from: 0, to: 1, part: "below", primary: false },
    ]);
    expect(graph.rows.map((row) => row.lane)).toEqual([0, 1, 0, 0]);
    expect(graph.rows[2].edges).toContainEqual({ from: 1, to: 0, part: "all", primary: true });
    expect(graph.rows[3].edges).toEqual([{ from: 0, to: 0, part: "above", primary: true }]);
  });

  it("keeps active links open across the limit and keeps disconnected commits separate", () => {
    const graph = commitGraph(
      [
        { sha: "head", parents: ["one", "two", "three"] },
        { sha: "independent", parents: [] },
        { sha: "two", parents: ["past-limit"] },
      ],
      "head",
    );
    expect(graph.width).toBe(4);
    expect(graph.rows[1].lane).toBe(3);
    expect(graph.rows[1].edges.every((edge) => edge.part === "all")).toBe(true);
    expect(graph.rows[2].edges).toContainEqual({ from: 1, to: 1, part: "below", primary: false });
  });
});
