// Whether the agent's current turn has touched a file: a tool call that names it (its locations) or edits it (a diff).
// While it has, the file's editor is read-only, so the user's typing and the agent's edits do not cross.
import type { TranscriptItem } from "@/state/transcript";

/** `p` as an absolute path with `/` separators (a relative path is taken from `base`) */
function absolute(p: string, base: string | null): string {
  let out = p.replace(/\\/g, "/");
  if (!out.startsWith("/") && !/^[A-Za-z]:\//.test(out) && base) out = `${base.replace(/\\/g, "/").replace(/\/+$/, "")}/${out.replace(/^\.\//, "")}`;
  return out.replace(/\/+$/, "");
}

/** The items of the turn in progress touch `path` (absolute). The turn starts after the last finished one or the last prompt */
export function touchedInTurn(items: readonly TranscriptItem[], path: string, base: string | null): boolean {
  const target = absolute(path, base);
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "stats" || item.kind === "user") return false;
    if (item.kind !== "tool") continue;
    if (item.path && absolute(item.path, base) === target) return true;
    if (item.diffs.some((d) => absolute(d.path, base) === target)) return true;
  }
  return false;
}
