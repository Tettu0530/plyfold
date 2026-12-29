// What is lost with a worktree: said wherever deleting one is confirmed
import { useEffect, useState } from "react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { uncommittedIn, type Uncommitted } from "@/lib/worktreeCleanup";

/** The files with uncommitted changes in the sessions' worktrees. `ready` is false until git has answered, or failed to */
export function useUncommitted(ids: readonly string[]): { uncommitted: Uncommitted; ready: boolean } {
  const key = ids.join("\0");
  const [found, setFound] = useState<{ key: string; uncommitted: Uncommitted }>({ key: "", uncommitted: {} });
  useEffect(() => {
    if (!key) return;
    let live = true;
    const asked = key.split("\0");
    api
      .uncommittedFiles(asked)
      .then((list) => live && setFound({ key, uncommitted: Object.fromEntries(list) }))
      .catch(() => live && setFound({ key, uncommitted: Object.fromEntries(asked.map((id) => [id, null])) }));
    return () => {
      live = false;
      // Asked for the same worktrees again later, the old answer does not stand in for the new one
      setFound({ key: "", uncommitted: {} });
    };
  }, [key]);
  const ready = !key || found.key === key;
  return { uncommitted: key && ready ? found.uncommitted : {}, ready };
}

/** Says that uncommitted changes go with the worktrees of `ids`. Nothing when there are none */
export function UncommittedNote({ ids, uncommitted, className }: { ids: readonly string[]; uncommitted: Uncommitted; className?: string }) {
  const t = useT();
  const { worktrees, files, unknown } = uncommittedIn(ids, uncommitted);
  if (worktrees === 0 && !unknown) return null;
  return (
    <p className={className}>
      {worktrees > 0 && t(ids.length === 1 ? "sidebar.uncommittedLost" : "sidebar.uncommittedLostMany", { count: ids.length === 1 ? files : worktrees })}
      {worktrees > 0 && unknown && " "}
      {unknown && t("sidebar.uncommittedUnknown")}
    </p>
  );
}
