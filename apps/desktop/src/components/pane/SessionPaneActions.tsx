import { ArrowUp, Columns3, Diff, Ellipsis, GitBranch, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useT } from "@/i18n";
import { canFork } from "@/lib/agents";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { comparePaneOf, diffPaneOf, gitPaneOf, isListed, leavesShowing, useIsGitFolder, useStore } from "@/state/store";
import { unpushed, useGitInfo } from "./GitMenu";
import { PaneTools } from "./PaneTools";
import { ReviewButton } from "./Review";
import { SideChatButton } from "./SideChat";

const ACTION = "flex h-6 shrink-0 items-center justify-center rounded-md px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground";

export function SessionPaneActions({ id, compact }: { id: string; compact: boolean }) {
  const t = useT();
  const view = useStore((s) => s.sessions[id]);
  const sideOpen = useStore((s) => !!s.sideChats[id]);
  const gitOpen = useStore((s) => leavesShowing(s, gitPaneOf(id)));
  const diffOpen = useStore((s) => leavesShowing(s, diffPaneOf(id)));
  const diffVersion = useStore((s) => s.diffVersion);
  const [moreOpen, setMoreOpen] = useState(false);
  const [diffStat, setDiffStat] = useState<{ added: number; removed: number } | null>(null);
  const r = view?.record;
  const inGit = useIsGitFolder(r?.repo_path);
  const inRepo = !!r?.repo_path && !r.chat && inGit;
  const status = r?.status;
  const busy = status === "working" || status === "awaiting_permission" || status === "stalled";
  const git = useGitInfo(inRepo ? id : "", busy);

  useEffect(() => {
    if (!inRepo) return;
    let alive = true;
    const refresh = () =>
      api
        .sessionDiff(id, { kind: "working" })
        .then((d) => alive && setDiffStat({ added: d.files.reduce((a, f) => a + f.added, 0), removed: d.files.reduce((a, f) => a + f.removed, 0) }))
        .catch(() => alive && setDiffStat(null));
    void refresh();
    window.addEventListener("focus", refresh);
    const timer = busy ? setInterval(refresh, 15_000) : undefined;
    return () => {
      alive = false;
      window.removeEventListener("focus", refresh);
      if (timer) clearInterval(timer);
    };
  }, [id, status, inRepo, busy, diffVersion]);

  if (!view || !r) return null;
  const model = view.info?.config.find((o) => o.category === "model")?.current;
  const reported = view.info?.reported_model;
  const mismatch = model && reported && !reported.toLowerCase().includes(model.toLowerCase());
  const canSideChat = !!r.acp_session_id && canFork(r.agent);
  const showSideChatInMenu = canSideChat && !sideOpen;
  const showReviewInMenu = inRepo && !r.reviewer;

  const tools = (
    <>
      {(r.worktree_path || git.info) && (
        <button
          type="button"
          aria-label={t("pane.openDiff", { branch: r.branch ?? git.info?.branch ?? "" })}
          title={t("pane.openDiff", { branch: r.branch ?? git.info?.branch ?? "" })}
          onClick={() => useStore.getState().openDiff(id, "git")}
          className={cn(ACTION, "gap-1", gitOpen && "bg-accent text-foreground")}
        >
          <GitBranch className="size-3.5" aria-hidden />
          {git.info && unpushed(git.info) > 0 && (
            <span title={t("pane.gitUnpushed")}>
              <ArrowUp className="size-3" aria-hidden />
            </span>
          )}
        </button>
      )}
      {inRepo && (
        <button
          type="button"
          aria-label={t("diff.workingChanges")}
          title={t("diff.workingChanges")}
          onClick={() => useStore.getState().openDiff(id)}
          className={cn(ACTION, "gap-1 font-mono text-xs", diffOpen && "bg-accent text-foreground")}
        >
          <Diff className="size-3.5" aria-hidden />
          {!compact && diffStat && diffStat.added + diffStat.removed > 0 && (
            <>
              <span className="text-working">+{diffStat.added}</span>
              <span className="text-error">−{diffStat.removed}</span>
            </>
          )}
        </button>
      )}
      {r.run_group && <CompareButton group={r.run_group} from={id} />}
    </>
  );

  return (
    <div role="group" aria-label={t("pane.sessionActions")} className="flex shrink-0 items-center gap-0.5 border-l px-1">
      {mismatch && (
        <span title={t("pane.modelMismatch", { model })} className="px-1 text-permission">
          <TriangleAlert className="size-3.5" role="img" aria-label={t("pane.modelMismatch", { model })} />
        </span>
      )}
      {!compact && tools}
      {inRepo && r.reviewer && <ReviewButton mainId={id} />}
      {canSideChat && sideOpen && <SideChatButton mainId={id} />}
      <Popover open={moreOpen} onOpenChange={setMoreOpen}>
        <PopoverTrigger asChild>
          <button type="button" aria-label={t("pane.moreActions")} title={t("pane.moreActions")} className={cn(ACTION, "w-6")}>
            <Ellipsis className="size-4" aria-hidden />
          </button>
        </PopoverTrigger>
        <PopoverContent
          aria-label={t("pane.sessionActions")}
          align="end"
          inset="compact"
          className="z-[57] flex max-h-(--radix-popover-content-available-height) w-max max-w-[calc(100vw-1rem)] flex-col gap-0.5 overflow-y-auto"
        >
          {compact && <div className="flex flex-wrap items-center gap-0.5">{tools}</div>}
          <PaneTools scope={id} transcript={view.transcript} alive={status !== "closed" && status !== "error"} onClose={() => setMoreOpen(false)} />
          {showReviewInMenu && <ReviewButton mainId={id} showLabel />}
          {showSideChatInMenu && <SideChatButton mainId={id} showLabel />}
        </PopoverContent>
      </Popover>
    </div>
  );
}

function CompareButton({ group, from }: { group: string; from: string }) {
  const t = useT();
  const open = useStore((s) => leavesShowing(s, comparePaneOf(group)));
  const count = useStore((s) => Object.values(s.sessions).filter((v) => isListed(v) && v.record.run_group === group).length);
  return (
    <button
      type="button"
      aria-label={t("compare.openPane", { count })}
      title={t("compare.openPane", { count })}
      onClick={() => useStore.getState().openCompare(group, from)}
      className={cn(ACTION, "gap-1 font-mono text-xs", open && "bg-accent text-foreground")}
    >
      <Columns3 className="size-3.5" aria-hidden />
      <span className="tabular">{count}</span>
    </button>
  );
}
