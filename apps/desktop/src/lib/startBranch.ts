import { useEffect, useState } from "react";

import { api } from "./api";
import type { StartBranches } from "./types";

/** The branch a new worktree starts from: the one picked, else the default. null when neither is known */
export function chosenBase(branches: StartBranches | null, picked: string | null | undefined): string | null {
  return picked || branches?.default || null;
}

/** The branches that match every word of `query`, local ones and remote ones kept apart, the default first in its group */
export function filterBranches(branches: StartBranches, query: string): { local: string[]; remote: string[] } {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const match = (name: string) => words.every((w) => name.toLowerCase().includes(w));
  const first = (list: string[]) => {
    const found = list.filter(match);
    const i = branches.default ? found.indexOf(branches.default) : -1;
    return i > 0 ? [found[i], ...found.slice(0, i), ...found.slice(i + 1)] : found;
  };
  return { local: first(branches.local), remote: first(branches.remote) };
}

/** Per folder: what is known locally, then (once per folder and run) what a quick fetch brought */
const cache = new Map<string, StartBranches>();
const fetched = new Set<string>();

/** The branches a new session in `repo` can start from. Reads them at once, then fetches the remote once per run */
export function useStartBranches(repo: string | null | undefined, enabled: boolean): StartBranches | null {
  const [branches, setBranches] = useState<StartBranches | null>(() => (repo ? (cache.get(repo) ?? null) : null));
  useEffect(() => {
    if (!repo || !enabled) return;
    let alive = true;
    setBranches(cache.get(repo) ?? null);
    const keep = (list: StartBranches) => {
      cache.set(repo, list);
      if (alive) setBranches(list);
    };
    void api
      .startBranches(repo, false)
      .then((list) => {
        keep(list);
        if (fetched.has(repo)) return;
        fetched.add(repo);
        return api.startBranches(repo, true).then(keep);
      })
      .catch(() => alive && setBranches(null));
    return () => {
      alive = false;
    };
  }, [repo, enabled]);
  return repo && enabled ? branches : null;
}
