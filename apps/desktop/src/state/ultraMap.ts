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

export function ultraMap(tasks: readonly UltraTask[], available: number): UltraMap {
  const columns = Math.max(1, Math.floor(available / (NODE_WIDTH + GAP_X)));
  const nodes: MapNode[] = [];
  let y = 0;
  for (const stage of stagesOf(tasks)) {
    stage.forEach((task, i) => {
      nodes.push({ task, x: (i % columns) * (NODE_WIDTH + GAP_X), y: y + Math.floor(i / columns) * (NODE_HEIGHT + GAP_ROW) });
    });
    const rows = Math.ceil(stage.length / columns);
    y += rows * NODE_HEIGHT + (rows - 1) * GAP_ROW + GAP_STAGE;
  }
  const at = new Map(nodes.map((n) => [n.task.id, n]));
  const edges = nodes.flatMap((to) =>
    [...new Set(to.task.depends_on)].flatMap((id) => {
      const from = at.get(id);
      if (!from || from.y >= to.y) return [];
      const [x1, y1, x2, y2] = [from.x + NODE_WIDTH / 2, from.y + NODE_HEIGHT, to.x + NODE_WIDTH / 2, to.y];
      const bend = GAP_STAGE / 2;
      // Rows in between: down the gap beside its column, so the line does not pass behind a task it has nothing to do with
      const rowsBetween = nodes.some((n) => n.y > from.y && n.y < to.y);
      if (!rowsBetween) return [{ from: id, to: to.task.id, path: `M${x1} ${y1}C${x1} ${y1 + bend} ${x2} ${y2 - bend} ${x2} ${y2}` }];
      const gap = from.x + NODE_WIDTH + GAP_X / 2;
      const r = GAP_ROW / 2;
      const out = `M${x1} ${y1}Q${x1} ${y1 + r} ${x1 + r} ${y1 + r}H${gap - r}Q${gap} ${y1 + r} ${gap} ${y1 + 2 * r}`;
      // A stage's own further rows leave only the small gap above them: turn into it square, not in a wide curve
      const tight = nodes.some((n) => n.y === to.y - NODE_HEIGHT - GAP_ROW);
      const side = x2 < gap ? -r : r;
      const into = tight
        ? `V${y2 - 2 * r}Q${gap} ${y2 - r} ${gap + side} ${y2 - r}H${x2 - side}Q${x2} ${y2 - r} ${x2} ${y2}`
        : `V${y2 - GAP_STAGE}C${gap} ${y2 - bend} ${x2} ${y2 - bend} ${x2} ${y2}`;
      const path = out + into;
      return [{ from: id, to: to.task.id, path }];
    }),
  );
  return {
    nodes,
    edges,
    // With room for a line beside the last column
    width: nodes.reduce((w, n) => Math.max(w, n.x + NODE_WIDTH + GAP_X / 2 + 1), 0),
    height: Math.max(0, y - GAP_STAGE),
  };
}
