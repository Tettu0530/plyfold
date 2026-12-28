import { ArrowUp, Bot, Columns3, Diff, Ellipsis, GitBranch, PanelRight, PanelRightClose } from "lucide-react";
import { useVisible } from "@/lib/visibility";
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useT } from "@/i18n";
import { canFork } from "@/lib/agents";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { touchedFiles, currentPlan } from "@/state/paneData";
import { comparePaneOf, diffPaneOf, gitPaneOf, isListedRecord, leavesShowing, useIsGitFolder, useStore } from "@/state/store";
import { unpushed, useGitInfo } from "./GitMenu";
import { ActionTip } from "../ActionTip";

const ACTION = "flex h-6 shrink-0 items-center justify-center rounded-md px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground";

export function SessionPaneActions({ id, compact }: { id: string; compact: boolean }) {
  const t = useT();
  const r = useStore((s) => s.records[id]);
  const sidePanel = useStore((s) => s.sidePanels[id]);
  const gitOpen = useStore((s) => leavesShowing(s, gitPaneOf(id)));
  const diffOpen = useStore((s) => leavesShowing(s, diffPaneOf(id)));
  const diffVersion = useStore((s) => s.diffVersion);
  const hasSubagents = useStore((s) => (s.subagentsByParent[id]?.length ?? 0) > 0);
  const [moreOpen, setMoreOpen] = useState(false);
  const [diffStat, setDiffStat] = useState<{ added: number; removed: number } | null>(null);
  const inGit = useIsGitFolder(r?.repo_path);
  const inRepo = !!r?.repo_path && !r.chat && inGit;
  const status = r?.status;
  const busy = status === "working" || status === "awaiting_permission" || status === "stalled";
  const git = useGitInfo(inRepo ? id : "", busy);

  // Polling refreshes what is on screen: none while the tab is behind another or the window is hidden
  const visible = useVisible();
  useEffect(() => {
    if (!inRepo || !visible) return;
    let alive = true;
    const refresh = () =>
      api
        .sessionDiffStats(id, true)
        .then((stats) => alive && setDiffStat(stats))
        .catch(() => alive && setDiffStat(null));
    void refresh();
    window.addEventListener("focus", refresh);
    const timer = busy ? setInterval(refresh, 15_000) : undefined;
    return () => {
      alive = false;
      window.removeEventListener("focus", refresh);
      if (timer) clearInterval(timer);
    };
  }, [visible, id, status, inRepo, busy, diffVersion]);

  if (!r) return null;
  const canSideChat = !!r.acp_session_id && canFork(r.agent);
  const hasTools = !!(r.worktree_path || git.info || inRepo || r.run_group || hasSubagents);
  const showMoreMenu = (compact && hasTools) || !!(r.worktree_path || git.info);

  const togglePanel = () => {
    const state = useStore.getState();
    if (state.sidePanels[id]) {
      state.closeSidePanel(id);
      return;
    }
    const subList = state.subagentsByParent[id] ?? [];
    if (subList.length > 0) {
      const singleId = subList.length === 1 ? (state.subagents[subList[0]]?.info.id ?? null) : null;
      state.openSidePanel(id, { tab: "subagent", subagentId: singleId });
      return;
    }
    if (r.reviewer) {
      state.openSidePanel(id, { tab: "review" });
      return;
    }
    if (state.sideChats[id]) {
      state.openSidePanel(id, { tab: "sideChat" });
      return;
    }
    const transcript = state.sessions[id]?.transcript;
    const items = transcript?.items;
    if (items && touchedFiles(items).length > 0) {
      state.openSidePanel(id, { tab: "files" });
      return;
    }
    if (items && currentPlan(items).length > 0) {
      state.openSidePanel(id, { tab: "plan" });
      return;
    }
    if (transcript && transcript.backgroundTasks.length > 0) {
      state.openSidePanel(id, { tab: "shells" });
      return;
    }
    if (canSideChat) {
      state.openSidePanel(id, { tab: "sideChat" });
      return;
    }
    state.openSidePanel(id, { tab: "files" });
  };

  // Git sits in the ⋯ menu with a label; the header keeps the buttons that show a count
  const gitButton = (r.worktree_path || git.info) && (
    <button
      type="button"
      onClick={() => {
        setMoreOpen(false);
        useStore.getState().openDiff(id, "git");
      }}
      className={cn(ACTION, "w-full justify-start gap-2 px-1.5 text-xs", gitOpen && "bg-accent text-foreground")}
    >
      <GitBranch className="size-3.5" aria-hidden />
      <span className="min-w-0 truncate">{t("pane.openDiff", { branch: r.branch ?? git.info?.branch ?? "" })}</span>
      {git.info && unpushed(git.info) > 0 && (
        <span className="ml-auto flex items-center gap-0.5 font-mono tabular-nums" title={t("pane.gitUnpushed")}>
          <ArrowUp className="size-3" aria-hidden />
          {unpushed(git.info)}
        </span>
      )}
    </button>
  );

  const tools = (
    <>
      {inRepo && (
        <ActionTip label={t("diff.workingChanges")} action="openDiff">
          <button
            type="button"
            aria-label={t("diff.workingChanges")}
            onClick={() => useStore.getState().openDiff(id)}
            className={cn(ACTION, "gap-1 font-mono text-xs", diffOpen && "bg-accent text-foreground")}
          >
            <Diff className="size-3.5" aria-hidden />
            <span className="font-sans">{t("pane.diffShort")}</span>
            {!compact && diffStat && diffStat.added + diffStat.removed > 0 && (
              <>
                <span className="text-working">+{diffStat.added}</span>
                <span className="text-error">−{diffStat.removed}</span>
              </>
            )}
          </button>
        </ActionTip>
      )}
      {r.run_group && <CompareButton group={r.run_group} from={id} />}
      {hasSubagents && <SubagentsButton parentId={id} />}
    </>
  );

  return (
    <div role="group" aria-label={t("pane.sessionActions")} className="flex shrink-0 items-center gap-0.5 border-l px-1">
      {!compact && tools}
      <ActionTip label={t(sidePanel ? "side.closePanel" : "side.openPanel")}>
        <button
          type="button"
          aria-label={t(sidePanel ? "side.closePanel" : "side.openPanel")}
          aria-pressed={!!sidePanel}
          onClick={togglePanel}
          className={cn(ACTION, "w-6", sidePanel && "bg-accent text-foreground")}
        >
          {sidePanel ? <PanelRightClose className="size-3.5" aria-hidden /> : <PanelRight className="size-3.5" aria-hidden />}
        </button>
      </ActionTip>
      {showMoreMenu && (
        <Popover open={moreOpen} onOpenChange={setMoreOpen}>
          <PopoverTrigger asChild>
            <button type="button" aria-label={t("pane.moreActions")} title={t("pane.moreActions")} className={cn(ACTION, "relative w-6")}>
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
            {gitButton}
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

function SubagentsButton({ parentId }: { parentId: string }) {
  const t = useT();
  const panelActive = useStore((s) => s.sidePanels[parentId]?.tab === "subagent");
  const ids = useStore((s) => s.subagentsByParent[parentId]);
  const summary = useStore(
    useShallow((s) => {
      const list = s.subagentsByParent[parentId] ?? [];
      let count = 0;
      let needsApproval = false;
      let running = false;
      let firstId: string | null = null;
      for (const paneId of list) {
        const sub = s.subagents[paneId];
        if (!sub) continue;
        count++;
        if (firstId === null) firstId = sub.info.id;
        if (sub.permissions.length > 0 || sub.info.state === "requires_action") needsApproval = true;
        else if (sub.info.state === "running" || sub.info.state === "waiting") running = true;
      }
      return { count, needsApproval, running, firstId };
    }),
  );
  if (!ids?.length || summary.count === 0) return null;

  const buttonClass = cn(
    ACTION,
    "gap-1 font-mono text-xs",
    panelActive && "bg-accent text-foreground",
    summary.needsApproval ? "text-permission" : summary.running && "text-working",
  );

  return (
    <button
      type="button"
      aria-label={t("subagent.listButton", { count: summary.count })}
      title={t("subagent.listButton", { count: summary.count })}
      aria-pressed={panelActive}
      onClick={() => {
        const state = useStore.getState();
        if (state.sidePanels[parentId]?.tab === "subagent") {
          state.closeSidePanel(parentId);
        } else {
          state.openSidePanel(parentId, { tab: "subagent", subagentId: summary.count === 1 ? summary.firstId : null });
        }
      }}
      className={buttonClass}
    >
      <Bot className="size-3.5" aria-hidden />
      <span className="tabular">{summary.count}</span>
    </button>
  );
}

function CompareButton({ group, from }: { group: string; from: string }) {
  const t = useT();
  const open = useStore((s) => leavesShowing(s, comparePaneOf(group)));
  const count = useStore((s) => {
    let n = 0;
    for (const key in s.records) {
      const r = s.records[key];
      if (isListedRecord(r) && r.run_group === group) n++;
    }
    return n;
  });
  return (
    <button
      type="button"
      aria-label={t("compare.openPane", { count })}
      title={t("compare.openPane", { count })}
      onClick={() => useStore.getState().openCompare(group, from)}
      className={cn(ACTION, "gap-1 font-mono text-xs", open && "bg-accent text-foreground")}
    >
      <Columns3 className="size-3.5" aria-hidden />
      <span className="font-sans">{t("pane.compareShort")}</span>
      <span className="tabular">{count}</span>
    </button>
  );
}
