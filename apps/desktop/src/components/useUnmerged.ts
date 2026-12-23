import { useEffect, useState } from "react";

import { api } from "@/lib/api";
import { unmergedBranches } from "@/lib/branches";
import type { UnmergedBranch } from "@/lib/types";

/**
 * The branches among the sessions' that hold unmerged commits (what "delete worktree and branch" would keep). Empty
 * while the count is loading or cannot be made
 */
export function useUnmerged(ids: string[]): UnmergedBranch[] {
  const key = ids.join("\0");
  const [found, setFound] = useState<{ key: string; list: UnmergedBranch[] }>({ key: "", list: [] });
  useEffect(() => {
    if (!key) return;
    let live = true;
    api
      .unmergedCommits(key.split("\0"))
      .then((list) => live && setFound({ key, list: unmergedBranches(list) }))
      .catch(() => live && setFound({ key, list: [] }));
    return () => {
      live = false;
    };
  }, [key]);
  return key && found.key === key ? found.list : [];
}
