import { ProviderLogo } from "../icons";
import { isStopped } from "@/lib/types";
// Unified right-hand companion subpanel inside a session pane:
// consolidates Diff, Git, Subagents, Touched Files, Side Chat, and Review into one resizable slot with top tab switching and pop-out.

import { ArrowUp, Bot, Columns2, Diff, FileText, GitBranch, ListChecks, MessageCircleQuestionMark, Network, ScanSearch, SquareTerminal, X } from "lucide-react";
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { SessionRecord } from "@/lib/types";
import { useVisible } from "@/lib/visibility";
import { canFork } from "@/lib/agents";
import { cn } from "@/lib/utils";
import {
  CHILD_LIST,
  delegatedChildren,
  delegatedPaneId,
  delegatedSessionOf,
  diffPaneOf,
  gitPaneOf,
  isBusyStatus,
  subagentPaneOf,
  useIsGitFolder,
  useStore,
  workflowIdsOf,
  type SessionSidePanel as Panel,
} from "@/state/store";
import { paneOf } from "@/state/paneTabs";
import { ColumnResizer } from "./columnLayout";
import { unpushed, useGitInfo } from "./GitMenu";
import { ActiveFinishedList, BackgroundShellList, PlanList, useSessionToolsData } from "./PaneTools";
import { ReviewBody } from "./Review";
import { SideChatBody } from "./SideChat";
import { SIDE_MIN, useSideColumnWidth } from "./sideColumn";
import { SubagentTranscriptView } from "./SubagentPane";
import { DelegatedListRow, DelegatedSessionView } from "./DelegatedSession";
import { ChildHeader, ChildRow } from "./ChildCard";
import { isSubagentActive } from "./subagentStatus";
import { WorkflowPanelTab } from "./WorkflowPanel";

const LazySessionFilesPanel = lazy(() => import("./FilesPane").then((m) => ({ default: m.SessionFilesPanel })));

const LazyDiffPane = lazy(() => import("./GitPane").then((m) => ({ default: m.DiffPane })));
const LazyGitPane = lazy(() => import("./GitWorkspacePane").then((m) => ({ default: m.GitWorkspacePane })));

const EMPTY_LIST: string[] = [];

/** Lines added and removed in the working tree, read again as the agent works. None while out of sight */
function useDiffStat(id: string, inRepo: boolean, busy: boolean, visible: boolean) {
  const diffVersion = useStore((s) => s.diffVersion);
  const [stat, setStat] = useState<{ added: number; removed: number } | null>(null);
  useEffect(() => {
    if (!inRepo || !visible) return;
    let alive = true;
    const refresh = () =>
      api
        .sessionDiffStats(id, true)
        .then((stats) => alive && setStat(stats))
        .catch(() => alive && setStat(null));
    void refresh();
    window.addEventListener("focus", refresh);
    const timer = busy ? setInterval(refresh, 15_000) : undefined;
    return () => {
      alive = false;
      window.removeEventListener("focus", refresh);
      if (timer) clearInterval(timer);
    };
  }, [visible, id, inRepo, busy, diffVersion]);
  return stat && stat.added + stat.removed > 0 ? stat : null;
}

type PanelProps = { mainId: string; pane: React.RefObject<HTMLElement | null> };

export const SessionSidePanel = memo(function SessionSidePanel({ mainId, pane }: PanelProps) {
  const panel = useStore((s) => s.sidePanels[mainId]);
  const record = useStore((s) => (s.sidePanels[mainId] ? s.records[mainId] : undefined));
  const lastSubagentId = useRef<string | null>(null);
  return panel && record ? <SidePanelContent mainId={mainId} pane={pane} panel={panel} record={record} lastSubagentId={lastSubagentId} /> : null;
});

function SidePanelContent({
  mainId,
  pane,
  panel,
  lastSubagentId,
  record: r,
}: PanelProps & { panel: Panel; lastSubagentId: React.RefObject<string | null>; record: SessionRecord }) {
  const t = useT();
  const hasSideChat = useStore((s) => !!s.sideChats[mainId]);
  const subagentIds = useStore((s) => s.subagentsByParent[mainId] ?? EMPTY_LIST);
  // Sessions this one's agent delegated to share the subagent tab
  // Sessions a workflow started are listed under the workflow instead
  const workflowIds = useStore((s) => workflowIdsOf(s, mainId));
  // The records themselves (kept while they do not change), summed up only when one changes
  const workflows = useStore(useShallow((s) => workflowIdsOf(s, mainId).map((id) => s.workflows[id])));
  const workflowSummary = useMemo(() => {
    let running = false;
    let pending = false;
    const sessions = new Set<string>();
    for (const w of workflows) {
      if (!w) continue;
      if (w.status === "running") running = true;
      if (w.status === "pending") pending = true;
      for (const a of w.agents) sessions.add(a.session);
    }
    return { running, pending, sessions: [...sessions].sort().join("\n") };
  }, [workflows]);
  const delegatedIds = useStore(
    useShallow((s) => {
      const inWorkflow = new Set(workflowSummary.sessions.split("\n"));
      return delegatedChildren(s.records, mainId)
        .map((r) => r.id)
        .filter((id) => !inWorkflow.has(id));
    }),
  );
  const subagentSummary = useStore(
    useShallow((s) => {
      const list = s.subagentsByParent[mainId] ?? [];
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
  const childCount = subagentSummary.count + delegatedIds.length;
  // The only child, when there is just one: a subagent's id, or a delegated session's tab id
  const onlyChild = childCount !== 1 ? null : (subagentSummary.firstId ?? delegatedPaneId(delegatedIds[0]));
  const alive = !isStopped(r.status);
  const { files, rows, plan, running: runningShells, done: donePlan } = useSessionToolsData(mainId, alive);
  const fileCount = files.length;
  const inGit = useIsGitFolder(r.repo_path);
  const inRepo = !!r.repo_path && !r.chat && inGit;
  const canSideChat = !!r.acp_session_id && canFork(r.agent);
  const visible = useVisible();
  const busy = isBusyStatus(r.status) || r.status === "stalled";
  const diffStat = useDiffStat(mainId, inRepo, busy, visible);
  const git = useGitInfo(inRepo && visible ? mainId : "", busy);
  const ahead = git.info ? unpushed(git.info) : 0;
  const slot = useStore((s) => paneOf(s, mainId) ?? s.focusedPane);

  const requestedSubId = panel.tab === "subagent" ? panel.subagentId : null;
  const requestedSubExists = useStore((s) => {
    if (!requestedSubId) return false;
    const delegated = delegatedSessionOf(requestedSubId);
    return delegated ? !!s.records[delegated] : !!s.subagents[subagentPaneOf(mainId, requestedSubId)];
  });
  const activeSubId =
    panel.tab === "subagent" ? (requestedSubId === CHILD_LIST ? null : requestedSubId && requestedSubExists ? requestedSubId : onlyChild) : null;

  useEffect(() => {
    if (activeSubId) lastSubagentId.current = activeSubId;
  }, [activeSubId, lastSubagentId]);

  const [width, setWidth, resetWidth] = useSideColumnWidth(pane, "plyfold.sidePanelWidth");
  const { openSidePanel, closeSidePanel } = useStore.getState();

  const showSubagentTab = childCount > 0 || panel.tab === "subagent";
  const showSideChatTab = canSideChat || hasSideChat || panel.tab === "sideChat";
  const showReviewTab = inRepo || !!r.reviewer || panel.tab === "review";
  const showWorkflowTab = workflowIds.length > 0 || panel.tab === "workflow";

  const showRepoTabs = inRepo || panel.tab === "diff" || panel.tab === "git";

  const selectSubagentTab = () => {
    const prev = lastSubagentId.current;
    const prevDelegated = delegatedSessionOf(prev);
    const prevValid = prev && (prevDelegated ? !!useStore.getState().records[prevDelegated] : !!useStore.getState().subagents[subagentPaneOf(mainId, prev)]);
    const target = prevValid ? prev : onlyChild;
    openSidePanel(mainId, { tab: "subagent", subagentId: target });
  };

  const tabClass = (active: boolean) =>
    cn(
      "flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs",
      active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground",
    );

  return (
    <aside aria-label={t("side.panelLabel")} data-drop-scope style={{ width }} className="relative flex shrink-0 flex-col border-l">
      <ColumnResizer edge="left" width={width} min={SIDE_MIN} onChange={setWidth} onReset={resetWidth} />
      <div className="flex min-h-0 grow flex-col overflow-hidden">
        <div role="tablist" aria-label={t("side.panelLabel")} className="flex h-9 shrink-0 items-center gap-0.5 border-b px-1.5">
          <div className="flex min-w-0 grow items-center gap-0.5 overflow-x-auto">
            {showRepoTabs && (
              <>
                <button
                  type="button"
                  role="tab"
                  aria-selected={panel.tab === "diff"}
                  aria-label={t("diff.workingChanges")}
                  title={t("diff.workingChanges")}
                  onClick={() => openSidePanel(mainId, { tab: "diff" })}
                  className={tabClass(panel.tab === "diff")}
                >
                  <Diff className="size-3.5 shrink-0" aria-hidden />
                  {panel.tab === "diff" && <span className="max-w-28 truncate font-medium">{t("pane.diffShort")}</span>}
                  {diffStat && (
                    <span className="shrink-0 font-mono text-[11px] tabular">
                      <span className="text-working">+{diffStat.added}</span> <span className="text-error">−{diffStat.removed}</span>
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={panel.tab === "git"}
                  aria-label="Git"
                  title="Git"
                  onClick={() => openSidePanel(mainId, { tab: "git" })}
                  className={tabClass(panel.tab === "git")}
                >
                  <GitBranch className="size-3.5 shrink-0" aria-hidden />
                  {panel.tab === "git" && <span className="font-medium">Git</span>}
                  {ahead > 0 && (
                    <span className="flex shrink-0 items-center font-mono text-[11px] text-muted-foreground tabular" title={t("pane.gitUnpushed")}>
                      <ArrowUp className="size-3" aria-hidden />
                      {ahead}
                    </span>
                  )}
                </button>
              </>
            )}
            {showSubagentTab && (
              <button
                type="button"
                role="tab"
                aria-selected={panel.tab === "subagent"}
                aria-label={t("subagent.listTitle")}
                title={t("subagent.listTitle")}
                onClick={selectSubagentTab}
                className={tabClass(panel.tab === "subagent")}
              >
                <Bot
                  className={cn("size-3.5 shrink-0", subagentSummary.needsApproval ? "text-permission" : subagentSummary.running && "text-working")}
                  aria-hidden
                />
                {panel.tab === "subagent" && <span className="max-w-28 truncate font-medium">{t("subagent.listTitle")}</span>}
                {subagentSummary.count > 0 && <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular">{subagentSummary.count}</span>}
              </button>
            )}
            {showWorkflowTab && (
              <button
                type="button"
                role="tab"
                aria-selected={panel.tab === "workflow"}
                aria-label={t("subagent.wfTab")}
                title={t("subagent.wfTab")}
                onClick={() => openSidePanel(mainId, { tab: "workflow", workflowId: workflowIds.length === 1 ? workflowIds[0] : null, sessionId: null })}
                className={tabClass(panel.tab === "workflow")}
              >
                {/* The tab keeps its own icon, colored by state like the subagent tab: waiting to be allowed, working */}
                <Network
                  className={cn("size-3.5 shrink-0", workflowSummary.pending ? "text-permission" : workflowSummary.running && "text-working")}
                  aria-hidden
                />
                {panel.tab === "workflow" && <span className="max-w-28 truncate font-medium">{t("subagent.wfTab")}</span>}
                {workflowIds.length > 1 && <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular">{workflowIds.length}</span>}
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={panel.tab === "files"}
              aria-label={t("pane.files")}
              title={t("pane.files")}
              onClick={() => openSidePanel(mainId, { tab: "files" })}
              className={tabClass(panel.tab === "files")}
            >
              <FileText className="size-3.5 shrink-0" aria-hidden />
              {panel.tab === "files" && <span className="max-w-28 truncate font-medium">{t("pane.files")}</span>}
              {fileCount > 0 && <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular">{fileCount}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={panel.tab === "plan"}
              aria-label={t("pane.plan")}
              title={t("pane.plan")}
              onClick={() => openSidePanel(mainId, { tab: "plan" })}
              className={tabClass(panel.tab === "plan")}
            >
              <ListChecks className="size-3.5 shrink-0" aria-hidden />
              {panel.tab === "plan" && <span className="max-w-28 truncate font-medium">{t("pane.plan")}</span>}
              {plan.length > 0 && (
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular">
                  {donePlan}/{plan.length}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={panel.tab === "shells"}
              aria-label={t("pane.shells")}
              title={t("pane.shells")}
              onClick={() => openSidePanel(mainId, { tab: "shells" })}
              className={tabClass(panel.tab === "shells")}
            >
              <SquareTerminal className={cn("size-3.5 shrink-0", runningShells > 0 && "text-working")} aria-hidden />
              {panel.tab === "shells" && <span className="max-w-28 truncate font-medium">{t("pane.shells")}</span>}
              {(runningShells > 0 || rows.length > 0) && (
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular">{runningShells || rows.length}</span>
              )}
            </button>
            {showSideChatTab && (
              <button
                type="button"
                role="tab"
                aria-selected={panel.tab === "sideChat"}
                aria-label={t("side.title")}
                title={t("side.title")}
                onClick={() => openSidePanel(mainId, { tab: "sideChat" })}
                className={tabClass(panel.tab === "sideChat")}
              >
                <MessageCircleQuestionMark className="size-3.5 shrink-0" aria-hidden />
                {panel.tab === "sideChat" && <span className="max-w-28 truncate font-medium">{t("side.title")}</span>}
              </button>
            )}
            {showReviewTab && (
              <button
                type="button"
                role="tab"
                aria-selected={panel.tab === "review"}
                aria-label={t("side.reviewTitle")}
                title={t("side.reviewTitle")}
                onClick={() => openSidePanel(mainId, { tab: "review" })}
                className={tabClass(panel.tab === "review")}
              >
                <ScanSearch className="size-3.5 shrink-0" aria-hidden />
                {panel.tab === "review" && <span className="max-w-28 truncate font-medium">{t("side.reviewTitle")}</span>}
              </button>
            )}
          </div>

          {(panel.tab === "diff" || panel.tab === "git") && (
            <button
              type="button"
              aria-label={t("side.openAsPane")}
              title={t("side.openAsPane")}
              onClick={() => {
                closeSidePanel(mainId);
                useStore.getState().openDiff(mainId, panel.tab === "git" ? "git" : "working", undefined, true);
              }}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Columns2 className="size-3.5" aria-hidden />
            </button>
          )}
          <button
            type="button"
            aria-label={t("side.closePanel")}
            title={t("side.closePanel")}
            onClick={() => closeSidePanel(mainId)}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>

        {panel.tab === "diff" && (
          <Suspense fallback={null}>
            <LazyDiffPane index={slot} id={diffPaneOf(mainId)} embedded />
          </Suspense>
        )}
        {panel.tab === "git" && (
          <Suspense fallback={null}>
            <LazyGitPane key={mainId} index={slot} id={gitPaneOf(mainId)} active={visible} embedded />
          </Suspense>
        )}
        {panel.tab === "subagent" && <SubagentPanelTab mainId={mainId} activeSubId={activeSubId} subagentIds={subagentIds} delegatedIds={delegatedIds} />}
        {panel.tab === "workflow" && <WorkflowPanelTab mainId={mainId} workflowId={panel.workflowId} sessionId={panel.sessionId} />}
        {panel.tab === "files" && (
          <Suspense fallback={null}>
            <LazySessionFilesPanel sessionId={mainId} />
          </Suspense>
        )}
        {panel.tab === "plan" && (
          <div className="flex min-h-0 grow flex-col gap-0.5 overflow-y-auto p-2">
            <PlanList plan={plan} />
          </div>
        )}
        {panel.tab === "shells" && (
          <div className="flex min-h-0 grow flex-col gap-1 overflow-y-auto p-2">
            <BackgroundShellList rows={rows} anchor={`${mainId}:shells`} />
          </div>
        )}
        {panel.tab === "sideChat" && <SideChatBody mainId={mainId} embedded />}
        {panel.tab === "review" && <ReviewBody mainId={mainId} embedded />}
      </div>
    </aside>
  );
}

function SubagentPanelTab({
  mainId,
  activeSubId,
  subagentIds,
  delegatedIds,
}: {
  mainId: string;
  activeSubId: string | null;
  subagentIds: string[];
  delegatedIds: string[];
}) {
  const t = useT();
  const delegated = delegatedSessionOf(activeSubId);
  const activePaneId = activeSubId ? subagentPaneOf(mainId, activeSubId) : null;
  // Only the header's fields: the transcript below subscribes on its own and changes on every streamed chunk
  const activeInfo = useStore((s) => (activePaneId ? s.subagents[activePaneId]?.info : undefined));
  const activeHasPermission = useStore((s) => (activePaneId ? (s.subagents[activePaneId]?.permissions.length ?? 0) > 0 : false));
  const parentAgent = useStore((s) => s.records[mainId]?.agent);
  const { openSidePanel, cancelSubagent } = useStore.getState();
  // Children still working (or waiting for permission) go on top, the finished ones fold away below
  const goingList = useStore(
    useShallow((s) => [
      ...subagentIds.filter((id) => {
        const child = s.subagents[id];
        return !!child && (isSubagentActive(child.info.state) || child.permissions.length > 0);
      }),
      ...delegatedIds.filter((id) => {
        const status = s.records[id]?.status;
        return !!status && (status === "working" || status === "starting" || status === "awaiting_permission" || status === "stalled");
      }),
    ]),
  );
  const goingIds = useMemo(() => new Set(goingList), [goingList]);

  if (delegated) return <DelegatedSessionView mainId={mainId} sessionId={delegated} />;

  if (activeInfo && activeSubId) {
    const info = activeInfo;
    const title = info.title || t("subagent.defaultTitle");
    const active = isSubagentActive(info.state);
    const hasPermission = activeHasPermission;
    const showDescription = !!info.description && info.description !== info.title;
    return (
      <div className="flex min-h-0 grow flex-col">
        <ChildHeader
          title={title}
          chip={{ logo: parentAgent && <ProviderLogo agent={parentAgent} className="size-3" />, text: info.model }}
          subtitle={showDescription ? info.description : null}
          state={{ state: info.state, stopReason: info.stop_reason, hasPermission, handedBack: !!info.handed_back }}
          onBack={() => openSidePanel(mainId, { tab: "subagent", subagentId: CHILD_LIST })}
          stopLabel={t("subagent.stopLabel", { title })}
          onStop={info.can_cancel && active ? () => void cancelSubagent(mainId, activeSubId) : undefined}
        />
        <SubagentTranscriptView parentId={mainId} subagentId={activeSubId} compact />
      </div>
    );
  }

  if (subagentIds.length === 0 && delegatedIds.length === 0) {
    return <p className="p-4 text-xs text-muted-foreground">{t("subagent.missing")}</p>;
  }

  const sub = (paneId: string) => <SubagentPanelListRow key={paneId} mainId={mainId} paneId={paneId} />;
  const del = (id: string) => <DelegatedListRow key={id} mainId={mainId} sessionId={id} />;
  return (
    <div className="flex min-h-0 grow flex-col gap-1 overflow-y-auto p-1.5">
      <ActiveFinishedList
        active={[...subagentIds.filter((id) => goingIds.has(id)).map(sub), ...delegatedIds.filter((id) => goingIds.has(id)).map(del)]}
        finished={[...subagentIds.filter((id) => !goingIds.has(id)).map(sub), ...delegatedIds.filter((id) => !goingIds.has(id)).map(del)]}
      />
    </div>
  );
}

function SubagentPanelListRow({ mainId, paneId }: { mainId: string; paneId: string }) {
  const t = useT();
  const info = useStore((s) => s.subagents[paneId]?.info);
  const hasPermission = useStore((s) => (s.subagents[paneId]?.permissions.length ?? 0) > 0);
  const parentAgent = useStore((s) => s.records[mainId]?.agent);
  if (!info) return null;
  const title = info.title || t("subagent.defaultTitle");
  const active = isSubagentActive(info.state);
  return (
    <ChildRow
      title={title}
      chip={{ logo: parentAgent && <ProviderLogo agent={parentAgent} className="size-3" />, text: info.model }}
      state={{ state: info.state, stopReason: info.stop_reason, hasPermission, handedBack: !!info.handed_back }}
      onOpen={() => useStore.getState().openSidePanel(mainId, { tab: "subagent", subagentId: info.id })}
      stopLabel={t("subagent.stopLabel", { title })}
      onStop={info.can_cancel && active ? () => void useStore.getState().cancelSubagent(mainId, info.id) : undefined}
    />
  );
}
