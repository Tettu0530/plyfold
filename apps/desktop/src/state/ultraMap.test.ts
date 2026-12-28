import { describe, expect, it } from "vitest";

import type { UltraTask } from "@/lib/types";
import { NODE_WIDTH, stagesOf, ultraMap } from "./ultraMap";

const task = (id: string, ...depends_on: string[]) => ({ id, title: id, depends_on, status: "planned" }) as unknown as UltraTask;
const ids = (tasks: UltraTask[]) => stagesOf(tasks).map((s) => s.map((t) => t.id));

describe("ultraMap", () => {
  it("puts each task after everything it depends on", () => {
    expect(ids([task("c", "a", "b"), task("a"), task("b", "a"), task("d", "a")])).toEqual([["a"], ["b", "d"], ["c"]]);
  });

  it("ignores unknown dependencies and does not hang on a cycle", () => {
    expect(ids([task("a", "gone"), task("x", "y"), task("y", "x")])).toEqual([["a"], ["x", "y"]]);
  });

  it("wraps a stage to the width there is, and never overlaps", () => {
    const tasks = [task("a"), task("b"), task("c"), task("d", "a", "c")];
    const wide = ultraMap(tasks, 3 * NODE_WIDTH + 100);
    expect(new Set(wide.nodes.slice(0, 3).map((n) => n.y)).size).toBe(1);
    const narrow = ultraMap(tasks, 10);
    expect(new Set(narrow.nodes.map((n) => n.x)).size).toBe(1);
    expect(new Set(narrow.nodes.map((n) => n.y)).size).toBe(4);
    expect(narrow.edges.map((e) => [e.from, e.to])).toEqual([
      ["a", "d"],
      ["c", "d"],
    ]);
  });

  it("takes a line past rows in between beside the column, not behind them", () => {
    const map = ultraMap([task("a"), task("b", "a"), task("c", "a", "b")], 10);
    const straight = map.edges.find((e) => e.from === "a" && e.to === "b")!;
    const around = map.edges.find((e) => e.from === "a" && e.to === "c")!;
    expect(straight.path).not.toContain("H");
    expect(Number(/V|H([\d.]+)/.exec(around.path)![1])).toBeGreaterThan(NODE_WIDTH);
    expect(map.width).toBeGreaterThan(NODE_WIDTH);
  });

  it("stands each stage in the middle", () => {
    const map = ultraMap([task("a"), task("b"), task("c", "a", "b")], 900);
    const middle = (...of: string[]) => {
      const xs = map.nodes.filter((n) => of.includes(n.task.id)).map((n) => n.x);
      return (Math.min(...xs) + Math.max(...xs) + NODE_WIDTH) / 2;
    };
    expect(middle("a", "b")).toBe(450);
    expect(middle("c")).toBe(450);
  });

  it("goes straight down between the tasks of a stage where it can", () => {
    const map = ultraMap([task("a"), task("b", "a"), task("c", "a"), task("d", "a", "b", "c")], 900);
    expect(map.edges.find((e) => e.from === "a" && e.to === "d")!.path).not.toContain("H");
  });

  it("is empty without a plan", () => {
    expect(ultraMap([], 500)).toEqual({ nodes: [], edges: [], width: 0, height: 0 });
  });
});
