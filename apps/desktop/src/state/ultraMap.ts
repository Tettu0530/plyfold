// Where an Ultra Workflow's tasks stand in its map: one row per stage (a task after every task it depends on), wrapped
// to the width there is, and a line from each dependency to the tasks waiting on it. Pure, so it can be tested
import type { UltraTask } from "@/lib/types";

export const NODE_WIDTH = 208;
export const NODE_HEIGHT = 68;
const GAP_X = 16;
/** Between stages, where the lines run; a wrapped stage's own rows stand closer */
const GAP_STAGE = 36;
const GAP_ROW = 12;

export interface MapNode {
  task: UltraTask;
  x: number;
  y: number;
}
export interface MapEdge {
  from: string;
  to: string;
  path: string;
}
export interface UltraMap {
  nodes: MapNode[];
  edges: MapEdge[];
  width: number;
  height: number;
}

/** The tasks by stage: those that depend on nothing, then those that depend only on earlier stages. Dependencies the
 * plan does not have are ignored; a cycle (the engine refuses one) ends up in a last stage */
export function stagesOf(tasks: readonly UltraTask[]): UltraTask[][] {
  const known = new Set(tasks.map((t) => t.id));
  const placed = new Set<string>();
  const stages: UltraTask[][] = [];
  let left = [...tasks];
  while (left.length > 0) {
    const ready = left.filter((t) => t.depends_on.every((d) => placed.has(d) || !known.has(d)));
    const stage = ready.length > 0 ? ready : left;
    stages.push(stage);
    for (const t of stage) placed.add(t.id);
    left = left.filter((t) => !placed.has(t.id));
  }
  return stages;
}

/** Where a line leaving at `from` can run down past the nodes between: straight on if nothing is in its way, else the
 * nearest gap beside one of them. `xs` holds unique column left positions of intermediate nodes */
function passage(from: number, to: number, xs: readonly number[]): number {
  const isClear = (x: number) => {
    if (x !== from && Math.abs(x - from) < GAP_ROW) return false;
    for (let i = 0; i < xs.length; i++) {
      if (x > xs[i] - GAP_X / 2 && x < xs[i] + NODE_WIDTH + GAP_X / 2) return false;
    }
    return true;
  };
  let best = from;
  let bestCost = Infinity;
  const consider = (x: number) => {
    if (!isClear(x)) return;
    const cost = Math.abs(x - from) + Math.abs(x - to);
    if (cost < bestCost) {
      best = x;
      bestCost = cost;
    }
  };
  consider(from);
  for (let i = 0; i < xs.length; i++) {
    consider(xs[i] + NODE_WIDTH + GAP_X / 2);
    consider(xs[i] - GAP_X / 2);
  }
  return best;
}

export function ultraMap(tasks: readonly UltraTask[], available: number): UltraMap {
  if (tasks.length === 0) return { nodes: [], edges: [], width: 0, height: 0 };
  const columns = Math.max(1, Math.floor(available / (NODE_WIDTH + GAP_X)));
  // Half a gap stays free on either side, for a line beside the outer columns
  const width = Math.max(Math.floor(available), columns * (NODE_WIDTH + GAP_X));
  const nodes: MapNode[] = [];
  let y = 0;
  for (const stage of stagesOf(tasks)) {
    // Each stage stands in the middle; its own rows keep to the same columns
    const across = Math.min(stage.length, columns) * (NODE_WIDTH + GAP_X) - GAP_X;
    const left = Math.floor((width - across) / 2);
    stage.forEach((task, i) => {
      nodes.push({ task, x: left + (i % columns) * (NODE_WIDTH + GAP_X), y: y + Math.floor(i / columns) * (NODE_HEIGHT + GAP_ROW) });
    });
    const rows = Math.ceil(stage.length / columns);
    y += rows * NODE_HEIGHT + (rows - 1) * GAP_ROW + GAP_STAGE;
  }
  const at = new Map(nodes.map((n) => [n.task.id, n]));
  const rowYs = new Set(nodes.map((n) => n.y));
  // Unique column x positions per row y (nodes are already in non-decreasing y order)
  const rowXs: { y: number; xs: number[] }[] = [];
  for (const n of nodes) {
    const last = rowXs[rowXs.length - 1];
    if (last && last.y === n.y) last.xs.push(n.x);
    else rowXs.push({ y: n.y, xs: [n.x] });
  }
  const edges = nodes.flatMap((to) =>
    [...new Set(to.task.depends_on)].flatMap((id) => {
      const from = at.get(id);
      if (!from || from.y >= to.y) return [];
      const [x1, y1, x2, y2] = [from.x + NODE_WIDTH / 2, from.y + NODE_HEIGHT, to.x + NODE_WIDTH / 2, to.y];
      const bend = GAP_STAGE / 2;
      const betweenXs: number[] = [];
      for (const row of rowXs) {
        if (row.y <= from.y) continue;
        if (row.y >= to.y) break;
        for (const x of row.xs) {
          if (!betweenXs.includes(x)) betweenXs.push(x);
        }
      }
      if (betweenXs.length === 0) return [{ from: id, to: to.task.id, path: `M${x1} ${y1}C${x1} ${y1 + bend} ${x2} ${y2 - bend} ${x2} ${y2}` }];
      // Rows in between: past them, so the line does not run behind a task it has nothing to do with
      const gap = passage(x1, x2, betweenXs);
      const r = GAP_ROW / 2;
      const turn = gap < x1 ? -r : r;
      const out = gap === x1 ? `M${x1} ${y1}` : `M${x1} ${y1}Q${x1} ${y1 + r} ${x1 + turn} ${y1 + r}H${gap - turn}Q${gap} ${y1 + r} ${gap} ${y1 + 2 * r}`;
      // A stage's own further rows leave only the small gap above them: turn into it square, not in a wide curve
      const tight = rowYs.has(to.y - NODE_HEIGHT - GAP_ROW);
      const side = x2 < gap ? -r : r;
      const into = !tight
        ? `V${y2 - GAP_STAGE}C${gap} ${y2 - bend} ${x2} ${y2 - bend} ${x2} ${y2}`
        : Math.abs(x2 - gap) < 2 * r
          ? `V${y2 - 2 * r}C${gap} ${y2 - r} ${x2} ${y2 - r} ${x2} ${y2}`
          : `V${y2 - 2 * r}Q${gap} ${y2 - r} ${gap + side} ${y2 - r}H${x2 - side}Q${x2} ${y2 - r} ${x2} ${y2}`;
      return [{ from: id, to: to.task.id, path: out + into }];
    }),
  );
  return { nodes, edges, width, height: y - GAP_STAGE };
}
