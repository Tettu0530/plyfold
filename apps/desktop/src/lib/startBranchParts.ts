// Choosing the branch a session starts from. Nothing here reads them, so the phone's page can use it too
import type { StartBranches } from "./types";

/** The branch a new worktree starts from: the one picked, else the default. null when neither is known */
export function chosenBase(branches: Pick<StartBranches, "default"> | null, picked: string | null | undefined): string | null {
  return picked || branches?.default || null;
}

/** The branches that match every word of `query`, local ones and remote ones kept apart, the default first in its group */
export function filterBranches(branches: Pick<StartBranches, "default" | "local" | "remote">, query: string): { local: string[]; remote: string[] } {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const match = (name: string) => words.every((w) => name.toLowerCase().includes(w));
  const first = (list: string[]) => {
    const found = list.filter(match);
    const i = branches.default ? found.indexOf(branches.default) : -1;
    return i > 0 ? [found[i], ...found.slice(0, i), ...found.slice(i + 1)] : found;
  };
  return { local: first(branches.local), remote: first(branches.remote) };
}
