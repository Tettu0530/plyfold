import { useEffect, useState } from "react";

import { api } from "./api";
import type { StartBranches } from "./types";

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
