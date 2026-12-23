// The file explorer's model: a folder's entries merged with what git thinks of them.
import type { DirEntry, FileState, GitFileState } from "./types";

export interface ExplorerEntry {
  name: string;
  /** Relative to the root, with `/` */
  rel: string;
  dir: boolean;
  ignored: boolean;
  /** A file's state; for a folder, the state of the changes inside it (added when every change below is new) */
  state: GitFileState | null;
}

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const parentOf = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");

/** The state shown on a folder: a conflict or deletion first, then a change, then only new files */
function folderState(states: GitFileState[]): GitFileState | null {
  if (states.length === 0) return null;
  for (const s of ["conflict", "deleted", "modified", "renamed"] as const) if (states.includes(s)) return s === "renamed" ? "modified" : s;
  return "added";
}

export function stateMap(states: FileState[]): Map<string, GitFileState> {
  return new Map(states.map((s) => [s.path, s.state]));
}

/** The changes below a folder ("" for the root) */
function statesBelow(states: Map<string, GitFileState>, rel: string): GitFileState[] {
  const prefix = rel ? `${rel}/` : "";
  const out: GitFileState[] = [];
  for (const [path, s] of states) if (path.startsWith(prefix)) out.push(s);
  return out;
}

/** One folder as the explorer shows it: what is on disk, plus deleted files and folders that are now gone */
export function folderEntries(rel: string, onDisk: DirEntry[], states: Map<string, GitFileState>): ExplorerEntry[] {
  const out: ExplorerEntry[] = onDisk.map((e) => {
    const path = join(rel, e.name);
    return {
      name: e.name,
      rel: path,
      dir: e.dir,
      ignored: e.ignored,
      state: e.dir ? folderState(statesBelow(states, path)) : (states.get(path) ?? null),
    };
  });
  const seen = new Set(onDisk.map((e) => e.name));
  for (const [path, s] of states) {
    if (s !== "deleted" || !path.startsWith(rel ? `${rel}/` : "")) continue;
    const rest = rel ? path.slice(rel.length + 1) : path;
    const name = rest.split("/")[0];
    if (seen.has(name)) continue;
    seen.add(name);
    const dir = rest.includes("/");
    const at = join(rel, name);
    out.push({ name, rel: at, dir, ignored: false, state: dir ? "deleted" : s });
  }
  return sortEntries(out);
}

function sortEntries(entries: ExplorerEntry[]): ExplorerEntry[] {
  return entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

/** Only the changed files, as folders and files under `rel` (for "Changes only") */
export function changedEntries(rel: string, states: Map<string, GitFileState>): ExplorerEntry[] {
  const prefix = rel ? `${rel}/` : "";
  const out = new Map<string, ExplorerEntry>();
  for (const [path, s] of states) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    const name = rest.split("/")[0];
    const at = join(rel, name);
    if (out.has(name)) continue;
    const dir = rest.includes("/");
    out.set(name, { name, rel: at, dir, ignored: false, state: dir ? folderState(statesBelow(states, at)) : s });
  }
  return sortEntries([...out.values()]);
}

/** Every folder that holds a change (to open them all in "Changes only") */
export function changedFolders(states: Map<string, GitFileState>): Set<string> {
  const out = new Set<string>();
  for (const path of states.keys()) {
    for (let p = parentOf(path); p; p = parentOf(p)) out.add(p);
  }
  return out;
}
