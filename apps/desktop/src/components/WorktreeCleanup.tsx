// Repositories → All repositories: every session worktree with its branch, last activity, size and whether its commits are merged,
// to delete many at once. Deleting goes through the same path as the session menu's "delete worktree and branch":
// the session goes, and a branch with commits found nowhere else is kept (git branch -d) and reported
import { GitBranch, GitMerge, HardDrive, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { age, bytes } from "@/lib/format";
import type { KeptBranch, SessionRecord, UnmergedBranch } from "@/lib/types";
import { cn } from "@/lib/utils";
import { mergedIds, mergeState, worktreeSessions } from "@/lib/worktreeCleanup";
import { isBusyStatus, useStore } from "@/state/store";
import { Spinner } from "./icons";
import { UncommittedNote, useUncommitted } from "./UncommittedNote";

const BUTTON = "inline-flex min-h-8 items-center gap-2 rounded-lg border border-input px-3 text-xs hover:bg-accent disabled:opacity-40";

/** A session whose agent is in a turn keeps its worktree until the turn ends */
const inUse = (r: SessionRecord) => isBusyStatus(r.status) || r.status === "stalled";

export function WorktreeCleanup() {
  const t = useT();
  const description = useId();
  const records = useStore((s) => s.records);
  const rows = useMemo(() => worktreeSessions(records), [records]);
  const key = rows.map((r) => r.id).join("\0");
  const [branches, setBranches] = useState<Record<string, UnmergedBranch>>({});
  const [sizes, setSizes] = useState<Record<string, number | null>>({});
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [kept, setKept] = useState<KeptBranch[]>([]);
  const [errors, setErrors] = useState<string[]>([]);

  // The merge counts come from git and the sizes from a walk of each folder: both off the list, filled in as they come
  useEffect(() => {
    if (!inTauri || !key) return;
    let live = true;
    const ids = key.split("\0");
    void api.unmergedCommits(ids).then(
      (list) => live && setBranches(Object.fromEntries(list.map((b) => [b.id, b]))),
      () => live && setBranches({}),
    );
    void api.worktreeSizes(ids).then(
      (list) => live && setSizes(Object.fromEntries(list)),
      () => live && setSizes({}),
    );
    return () => {
      live = false;
    };
  }, [key]);

  // A session that went away (deleted here or elsewhere) or started a turn drops out of the selection
  const selectable = rows.filter((r) => !inUse(r)).map((r) => r.id);
  const chosen = selectable.filter((id) => picked.has(id));
  const allPicked = selectable.length > 0 && chosen.length === selectable.length;
  const { uncommitted } = useUncommitted(inTauri ? rows.map((r) => r.id) : []);
  // Read again when the question is asked: an agent may have worked since the list was opened
  const { uncommitted: losing, ready } = useUncommitted(confirming ? chosen : []);
  const merged = mergedIds(selectable, branches, uncommitted);
  const keeping = chosen.filter((id) => mergeState(branches[id]).kind === "unmerged").length;

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  async function remove() {
    setRunning(true);
    setErrors([]);
    const keptNow: KeptBranch[] = [];
    const failed: string[] = [];
    // One at a time, as the trash does: each removal runs git in the repository
    for (const id of chosen) {
      const title = records[id]?.title ?? id;
      try {
        const branch = await useStore.getState().removeSession(id, true);
        if (branch) keptNow.push(branch);
      } catch (problem) {
        failed.push(t("settings.worktreesRemoveFailed", { title, error: String(problem) }));
      }
    }
    useStore.getState().noteKeptBranches(keptNow);
    setKept(keptNow);
    setErrors(failed);
    setPicked(new Set());
    setConfirming(false);
    setRunning(false);
  }

  if (rows.length === 0 && kept.length === 0) {
    return <p className="text-xs leading-relaxed text-muted-foreground">{t("settings.worktreesEmpty")}</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      {rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              className="size-3.5"
              checked={allPicked}
              disabled={selectable.length === 0 || running}
              ref={(el) => {
                if (el) el.indeterminate = !allPicked && chosen.length > 0;
              }}
              onChange={() => setPicked(allPicked ? new Set() : new Set(selectable))}
            />
            {t("settings.worktreesPicked", { count: chosen.length, total: rows.length })}
          </label>
          <button type="button" className={cn(BUTTON, "ml-auto")} disabled={merged.length === 0 || running} onClick={() => setPicked(new Set(merged))}>
            <GitMerge className="size-3.5" aria-hidden />
            {t("settings.worktreesPickMerged")}
          </button>
          <button
            type="button"
            className={cn(BUTTON, "text-error")}
            disabled={chosen.length === 0 || running}
            aria-describedby={confirming ? description : undefined}
            onClick={() => setConfirming(true)}
          >
            <Trash2 className="size-3.5" aria-hidden />
            {t("settings.worktreesRemove", { count: chosen.length })}
          </button>
        </div>
      )}

      {confirming && chosen.length > 0 && (
        <div role="alertdialog" aria-describedby={description} className="flex flex-col gap-2 rounded-lg border p-3">
          <div id={description} className="flex flex-col gap-1 text-xs leading-relaxed">
            <p className="text-muted-foreground">
              {t("settings.worktreesRemoveConfirm", { count: chosen.length })}
              {keeping > 0 && <> {t("sidebar.unmergedKeptMany", { count: keeping })}</>}
            </p>
            <UncommittedNote ids={chosen} uncommitted={losing} />
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={BUTTON} disabled={running} onClick={() => setConfirming(false)}>
              {t("common.cancel")}
            </button>
            <button type="button" className={cn(BUTTON, "text-error")} disabled={running || !ready} onClick={() => void remove()}>
              {running ? <Spinner className="size-3.5" aria-hidden /> : <Trash2 className="size-3.5" aria-hidden />}
              {t("settings.worktreesRemoveRun", { count: chosen.length })}
            </button>
          </div>
        </div>
      )}

      {(kept.length > 0 || errors.length > 0) && (
        <div role="status" className="flex flex-col gap-1 text-xs leading-relaxed">
          {kept.map((b) => (
            <p key={b.branch} className="flex items-start gap-2 text-muted-foreground">
              <GitBranch className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 break-words">{t("sidebar.keptBranch", { ...b })}</span>
            </p>
          ))}
          {errors.map((e) => (
            <p key={e} className="break-words whitespace-pre-wrap text-error">
              {e}
            </p>
          ))}
        </div>
      )}

      {rows.length > 0 && (
        <ul aria-label={t("settings.sectionWorktrees")} className="flex flex-col gap-0.5">
          {rows.map((r) => (
            <WorktreeRow
              key={r.id}
              r={r}
              branch={branches[r.id]}
              size={sizes[r.id]}
              uncommitted={uncommitted[r.id]}
              picked={picked.has(r.id)}
              disabled={running}
              onToggle={() => toggle(r.id)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function WorktreeRow({
  r,
  branch,
  size,
  uncommitted,
  picked,
  disabled,
  onToggle,
}: {
  r: SessionRecord;
  branch: UnmergedBranch | undefined;
  /** Bytes; null when too costly to count, undefined while counting */
  size: number | null | undefined;
  /** Files with uncommitted changes */
  uncommitted: number | null | undefined;
  picked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  const busy = inUse(r);
  const state = mergeState(branch);
  return (
    <li>
      <label
        title={busy ? t("settings.worktreesBusy") : (r.worktree_path ?? undefined)}
        className={cn("flex items-start gap-3 rounded-lg px-2 py-2 hover:bg-accent", busy ? "cursor-default opacity-60" : "cursor-pointer")}
      >
        <input type="checkbox" className="mt-0.5 size-3.5 shrink-0" checked={picked && !busy} disabled={busy || disabled} onChange={onToggle} />
        <span className="flex min-w-0 grow flex-col gap-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 grow truncate">{r.title}</span>
            {r.trashed_at && <Trash2 className="size-3 shrink-0 text-muted-foreground" aria-label={t("settings.worktreesTrashed")} />}
            <span className="shrink-0 font-mono text-xs text-muted-foreground tabular">{age(r.updated_at)}</span>
          </span>
          <span className="flex min-w-0 items-center gap-3 text-xs text-muted-foreground">
            <span className="flex min-w-0 items-center gap-1">
              <GitBranch className="size-3 shrink-0" aria-hidden />
              <span className="truncate font-mono">{r.branch ?? "—"}</span>
            </span>
            {state.kind === "merged" && (
              <span className="flex shrink-0 items-center gap-1">
                <GitMerge className="size-3" aria-hidden />
                {t("settings.worktreesMerged", { against: state.against })}
              </span>
            )}
            {state.kind === "unmerged" && <span className="shrink-0">{t("settings.worktreesUnmerged", { count: state.commits, against: state.against })}</span>}
            {!!uncommitted && <span className="shrink-0">{t("settings.worktreesUncommitted", { count: uncommitted })}</span>}
            {typeof size === "number" && (
              <span className="ml-auto flex shrink-0 items-center gap-1">
                <HardDrive className="size-3" aria-hidden />
                <span className="font-mono tabular">{bytes(size)}</span>
              </span>
            )}
          </span>
        </span>
      </label>
    </li>
  );
}
