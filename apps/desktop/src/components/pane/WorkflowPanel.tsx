// Workflows in the session's side panel: the workflows this session asked for, one of them in full (phases, agents,
// log, result), or one of its sessions
import { useCallback, useEffect } from "react";
import { ArrowLeft, ChevronRight, Network } from "lucide-react";
import { useShallow } from "zustand/react/shallow";

import { useT } from "@/i18n";
import { useStore, workflowIdsOf } from "@/state/store";
import { DelegatedSessionView } from "./DelegatedSession";
import { ActiveFinishedList } from "./PaneTools";
import { WorkflowCard } from "./WorkflowCard";
import { StatusMark } from "./workflowParts";

export function WorkflowPanelTab({ mainId, workflowId, sessionId }: { mainId: string; workflowId: string | null; sessionId: string | null }) {
  const t = useT();
  const workflows = useStore(useShallow((s) => workflowIdsOf(s, mainId).flatMap((id) => (s.workflows[id] ? [s.workflows[id]] : []))));
  const { openSidePanel, loadWorkflows } = useStore.getState();
  useEffect(() => {
    void loadWorkflows(mainId);
  }, [mainId, loadWorkflows]);

  const sorted = [...workflows].sort((a, b) => b.created_at - a.created_at);
  const current = sorted.find((w) => w.id === workflowId) ?? (sorted.length === 1 ? sorted[0] : undefined);
  const show = (id: string | null, session: string | null = null) => openSidePanel(mainId, { tab: "workflow", workflowId: id, sessionId: session });

  const currentId = current?.id ?? null;
  // Stable, so the agent rows (memoized) do not redraw for it
  const openAgent = useCallback(
    (session: string) => useStore.getState().openSidePanel(mainId, { tab: "workflow", workflowId: currentId, sessionId: session }),
    [mainId, currentId],
  );

  if (current && sessionId) {
    return <DelegatedSessionView mainId={mainId} sessionId={sessionId} onBack={() => show(current.id)} />;
  }
  if (current) {
    return (
      // A block, not a flex column: in a column the card (overflow-hidden) would shrink to the panel's height and clip
      // its log, leaving nothing to scroll
      <div className="min-h-0 grow overflow-y-auto p-1.5">
        {sorted.length > 1 && (
          <button
            type="button"
            onClick={() => show(null)}
            className="mb-1.5 flex h-6 w-fit items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            {t("subagent.wfAll")}
          </button>
        )}
        {/* An Ultra Workflow is followed in its own tab: here, how far it is and the way there */}
        <WorkflowCard key={current.id} workflow={current} parentId={mainId} full={!current.ultra} onOpenAgent={openAgent} />
      </div>
    );
  }
  if (sorted.length === 0) return <p className="p-4 text-xs text-muted-foreground">{t("subagent.wfNone")}</p>;
  const going = (w: (typeof sorted)[number]) => w.status === "pending" || w.status === "running";
  const item = (w: (typeof sorted)[number]) => (
    <button
      key={w.id}
      type="button"
      onClick={() => show(w.id)}
      className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent"
    >
      <Network className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 grow truncate text-foreground">{w.title}</span>
      {w.agents.length > 0 && (
        <span
          className="shrink-0 font-mono text-muted-foreground tabular"
          title={t("subagent.wfAgentsDone", { done: w.agents.filter((a) => a.finished_at !== null).length, count: w.agents.length })}
        >
          {w.agents.filter((a) => a.finished_at !== null).length}/{w.agents.length}
        </span>
      )}
      <StatusMark status={w.status} />
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
  return (
    <div className="flex min-h-0 grow flex-col gap-1 overflow-y-auto p-1.5">
      <ActiveFinishedList active={sorted.filter(going).map(item)} finished={sorted.filter((w) => !going(w)).map(item)} />
    </div>
  );
}
