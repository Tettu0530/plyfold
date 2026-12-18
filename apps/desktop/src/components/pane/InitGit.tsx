import { GitBranch } from "lucide-react";
import { useState } from "react";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { useStore } from "@/state/store";
import { Spinner } from "../icons";

/**
 * Make a folder that is not a git repository one (`git init` and an empty first commit), so worktrees, the Git view,
 * review and comparison become available. The folder's own files are left uncommitted
 */
export function InitGitButton({ path, className }: { path: string; className?: string }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!inTauri) return null;
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.initGit(path);
      useStore.setState((st) => ({ gitFolders: { ...st.gitFolders, [path]: true } }));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={className}>
      <button
        type="button"
        disabled={busy}
        onClick={() => void run()}
        className="inline-flex min-h-8 items-center gap-2 rounded-lg border border-input px-3 text-xs text-foreground hover:bg-accent disabled:opacity-40"
      >
        {busy ? <Spinner className="size-3.5" /> : <GitBranch className="size-3.5" aria-hidden />}
        {t("diff.initGit")}
      </button>
      {error && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {t("diff.initGitFailed", { error })}
        </p>
      )}
    </div>
  );
}
