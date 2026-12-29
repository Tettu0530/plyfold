// The trash: deleted sessions, listed from the rail's trash button
import { RotateCcw, Trash2 } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useT } from "@/i18n";
import { computerOf } from "@/lib/computerMark";
import type { KeptBranch, SessionRecord } from "@/lib/types";
import { useStore } from "@/state/store";
import { useLinks } from "@/state/store/links";
import { ProviderLogo } from "./icons";
import { UncommittedNote, useUncommitted } from "./UncommittedNote";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { useUnmerged } from "./useUnmerged";

/**
 * Sessions moved to the trash. Each can be restored as it was or
 * deleted for good; deleting asks whether its worktree and branch go too. Records left for 30 days are deleted at the
 * next start, without their worktrees
 */
export function TrashList({ items, onKept }: { items: SessionRecord[]; onKept: (kept: KeptBranch[]) => void }) {
  const t = useT();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const computers = useLinks((l) => l.computers);
  const connected = useLinks((l) => l.connected);
  // The trash of a computer that does not answer stays as it is
  const reachable = items.filter((r) => {
    const pc = computerOf(r.id);
    return !pc || connected[pc];
  });
  const { restoreSession, removeSession } = useStore.getState();
  const run = (p: Promise<KeptBranch | null | void>) => {
    setError(null);
    void p
      .then((kept) => {
        setConfirm(null);
        if (kept) onKept([kept]);
      })
      .catch((e) => setError(String(e)));
  };
  const anyWorktree = !!items.find((r) => r.id === confirm)?.worktree_path;
  const unmerged = useUnmerged(anyWorktree && confirm ? [confirm] : [])[0];
  const atRisk = anyWorktree && confirm ? [confirm] : [];
  const { uncommitted, ready } = useUncommitted(atRisk);
  const choices = confirm && (
    <div className="flex flex-col gap-0.5 nested-surface-1 border">
      <UncommittedNote ids={atRisk} uncommitted={uncommitted} className="px-2 py-1 text-xs leading-relaxed" />
      {anyWorktree && (
        <button
          type="button"
          disabled={!ready}
          onClick={() => run(removeSession(confirm, true))}
          className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-xs text-error hover:bg-error/10 disabled:opacity-50"
        >
          <Trash2 className="size-3.5" aria-hidden />
          {t("sessionMenu.deleteWithWorktree")}
        </button>
      )}
      {unmerged && <p className="px-2 pb-1 text-xs leading-relaxed text-muted-foreground">{t("sidebar.unmergedKept", { ...unmerged })}</p>}
      <button
        type="button"
        onClick={() => run(removeSession(confirm, false))}
        className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-xs text-error hover:bg-error/10"
      >
        <Trash2 className="size-3.5" aria-hidden />
        {anyWorktree ? t("sessionMenu.deleteRecordOnly") : t("sessionMenu.deleteRecord")}
      </button>
      <button type="button" onClick={() => setConfirm(null)} className="flex h-7 items-center rounded-md px-2 text-left text-xs hover:bg-accent">
        {t("sessionMenu.cancel")}
      </button>
    </div>
  );
  if (items.length === 0) return <p className="px-2 pt-0.5 pb-1 text-xs text-muted-foreground">{t("sidebar.trashEmpty")}</p>;
  return (
    <div className="flex flex-col gap-0.5">
      <div className="max-h-[min(35dvh,20rem)] overflow-y-auto overscroll-contain">
        {items.map((r) => (
          <div key={r.id} className="flex flex-col gap-1">
            <div className="group flex h-8 items-center gap-2 rounded-lg pr-1 pl-2 hover:bg-accent">
              <ProviderLogo agent={r.agent} className="text-muted-foreground" />
              <span className="min-w-0 grow truncate text-muted-foreground" title={r.title}>
                {r.title}
              </span>
              {computerOf(r.id) && (
                <span className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">{computers.find((c) => c.id === computerOf(r.id))?.name}</span>
              )}
              <button
                type="button"
                aria-label={t("sidebar.restore", { title: r.title })}
                title={t("sidebar.restore", { title: r.title })}
                onClick={() => run(restoreSession(r.id))}
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-background hover:text-foreground focus-visible:opacity-100"
              >
                <RotateCcw className="size-3.5" aria-hidden />
              </button>
              <button
                type="button"
                aria-label={t("sidebar.deleteForGood", { title: r.title })}
                title={t("sidebar.deleteForGood", { title: r.title })}
                onClick={() => setConfirm(r.id)}
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-background hover:text-error focus-visible:opacity-100"
              >
                <Trash2 className="size-3.5" aria-hidden />
              </button>
            </div>
            {confirm === r.id && choices}
          </div>
        ))}
      </div>
      {reachable.length > 0 && <EmptyTrashButton items={reachable} onKept={onKept} />}
      <p className="px-2 pt-0.5 text-xs leading-relaxed text-muted-foreground">{t("sidebar.trashNote")}</p>
      {error && <p className="px-2 text-xs whitespace-pre-wrap text-error">{error}</p>}
    </div>
  );
}

function EmptyTrashButton({ items, onKept }: { items: SessionRecord[]; onKept: (kept: KeptBranch[]) => void }) {
  const count = items.length;
  const withWorktrees = items.filter((r) => !!r.worktree_path).map((r) => r.id);
  const t = useT();
  const description = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const hasWorktrees = withWorktrees.length > 0;
  const unmerged = useUnmerged(open ? withWorktrees : []);
  const { uncommitted, ready } = useUncommitted(open ? withWorktrees : []);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next) setError(null);
  };
  const empty = async (removeWorktrees: boolean) => {
    setBusy(true);
    setError(null);
    try {
      onKept(await useStore.getState().emptyTrash(removeWorktrees, [...new Set(items.map((r) => computerOf(r.id)))]));
      changeOpen(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={(next) => !busy && changeOpen(next)}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="relative flex h-7 items-center gap-2 rounded-lg px-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-error data-[state=open]:bg-accent"
        >
          {t("sidebar.emptyTrash")}
        </button>
      </PopoverTrigger>
      <PopoverContent
        inset="compact"
        side="right"
        align="end"
        sideOffset={8}
        aria-label={t("sidebar.emptyTrash")}
        aria-describedby={description}
        aria-busy={busy}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancel.current?.focus();
        }}
        className="z-[58] flex w-64 flex-col gap-0.5 text-xs"
      >
        <p id={description} className="px-2 py-1.5 text-muted-foreground">
          {t("sidebar.emptyTrashConfirm", { count })}
          {unmerged.length > 0 && <> {t("sidebar.unmergedKeptMany", { count: unmerged.length })}</>}
        </p>
        <UncommittedNote ids={withWorktrees} uncommitted={uncommitted} className="px-2 pb-1.5" />
        {(hasWorktrees ? [false, true] : [false]).map((removeWorktrees) => (
          <button
            key={String(removeWorktrees)}
            type="button"
            disabled={busy || (removeWorktrees && !ready)}
            onClick={() => void empty(removeWorktrees)}
            className="flex min-h-7 items-center gap-2 rounded-md px-2 py-1 text-left text-error hover:bg-error/10 disabled:opacity-50"
          >
            <Trash2 className="size-3.5 shrink-0" aria-hidden />
            {t(removeWorktrees ? "sidebar.emptyTrashWithWorktrees" : hasWorktrees ? "sidebar.emptyTrashKeepWorktrees" : "sidebar.emptyTrash")}
          </button>
        ))}
        {error && (
          <p role="alert" className="px-2 py-1 whitespace-pre-wrap text-error">
            {error}
          </p>
        )}
        <button
          ref={cancel}
          type="button"
          disabled={busy}
          onClick={() => changeOpen(false)}
          className="flex h-7 items-center rounded-md px-2 text-left hover:bg-accent disabled:opacity-50"
        >
          {t("sessionMenu.cancel")}
        </button>
      </PopoverContent>
    </Popover>
  );
}
