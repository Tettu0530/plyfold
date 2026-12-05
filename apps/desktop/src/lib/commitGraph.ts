interface GraphCommit {
  sha: string;
  parents: string[];
}

export interface CommitEdge {
  from: number;
  to: number;
  part: "all" | "above" | "below";
  primary: boolean;
}

export interface CommitLanes {
  lane: number;
  primary: boolean;
  edges: CommitEdge[];
}

/** Lay out a topological Git log. Each open lane leads to a specific commit, even beyond the visible range. */
export function commitGraph(commits: GraphCommit[], head: string | null): { rows: CommitLanes[]; width: number } {
  const parentsBySha = new Map(commits.map(({ sha, parents }) => [sha, parents]));
  const firstParents = new Set<string>();
  for (let sha = head ?? undefined; sha && !firstParents.has(sha); sha = parentsBySha.get(sha)?.[0]) firstParents.add(sha);

  let active: string[] = [];
  let width = 0;
  const rows = commits.map(({ sha, parents }) => {
    const position = active.indexOf(sha);
    const lane = position < 0 ? active.length : position;
    const primary = firstParents.has(sha);
    const next = active.filter((target) => target !== sha);
    let insertion = lane;
    for (const parent of parents) {
      if (next.includes(parent)) continue;
      next.splice(insertion++, 0, parent);
    }
    const nextLanes = new Map(next.map((target, index) => [target, index]));
    const edges: CommitEdge[] = active.map((target, index) =>
      target === sha
        ? { from: index, to: lane, part: "above", primary }
        : { from: index, to: nextLanes.get(target)!, part: "all", primary: firstParents.has(target) },
    );
    for (const parent of new Set(parents)) {
      edges.push({ from: lane, to: nextLanes.get(parent)!, part: "below", primary: primary && parent === parents[0] });
    }
    width = Math.max(width, lane + 1, next.length);
    active = next;
    return { lane, primary, edges };
  });
  return { rows, width };
}
