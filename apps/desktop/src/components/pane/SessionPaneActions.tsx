import { Columns3, PanelRight, PanelRightClose } from "lucide-react";

import { useT } from "@/i18n";
import { canFork } from "@/lib/agents";
import { cn } from "@/lib/utils";
import { touchedFiles, currentPlan } from "@/state/paneData";
import { comparePaneOf, delegatedChildren, isBusyStatus, isListedRecord, leavesShowing, useIsGitFolder, useStore } from "@/state/store";
import { ActionTip } from "../ActionTip";
import { isSubagentActive } from "./subagentStatus";

const ACTION = "flex h-6 shrink-0 items-center justify-center rounded-md px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground";

/** The side panel holds everything beside the conversation (diff, Git, subagents, files …), so its button is the only one here.
 * A session started in a comparison also has the way back to it */
export function SessionPaneActions({ id, compact }: { id: string; compact: boolean }) {
  const t = useT();
  const r = useStore((s) => s.records[id]);
  const sidePanel = useStore((s) => s.sidePanels[id]);
  const inGit = useIsGitFolder(r?.repo_path);
  if (!r) return null;

  // Opened on what is most likely wanted now; the tabs lead to the rest
  const togglePanel = () => {
    const state = useStore.getState();
    if (state.sidePanels[id]) return state.closeSidePanel(id);
    const active = (state.subagentsByParent[id] ?? []).flatMap((pane) => {
      const sub = state.subagents[pane];
      return sub && (isSubagentActive(sub.info.state) || sub.permissions.length > 0) ? [sub.info.id] : [];
    });
    const delegated = delegatedChildren(state.records, id).some((c) => isBusyStatus(c.status));
    if (active.length > 0 || delegated) return state.openSidePanel(id, { tab: "subagent", subagentId: active.length === 1 && !delegated ? active[0] : null });
    if (r.reviewer) return state.openSidePanel(id, { tab: "review" });
    if (state.sideChats[id]) return state.openSidePanel(id, { tab: "sideChat" });
    if (r.repo_path && !r.chat && inGit) return state.openSidePanel(id, { tab: "diff" });
    const transcript = state.sessions[id]?.transcript;
    if (transcript && touchedFiles(transcript.items).length > 0) return state.openSidePanel(id, { tab: "files" });
    if (transcript && currentPlan(transcript.items).length > 0) return state.openSidePanel(id, { tab: "plan" });
    if (transcript && transcript.backgroundTasks.length > 0) return state.openSidePanel(id, { tab: "shells" });
    state.openSidePanel(id, { tab: r.acp_session_id && canFork(r.agent) ? "sideChat" : "files" });
  };

  return (
    <div role="group" aria-label={t("pane.sessionActions")} className="flex shrink-0 items-center gap-0.5 border-l px-1">
      {r.run_group && <CompareButton group={r.run_group} from={id} compact={compact} />}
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
    </div>
  );
}

function CompareButton({ group, from, compact }: { group: string; from: string; compact: boolean }) {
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
      {!compact && <span className="font-sans">{t("pane.compareShort")}</span>}
      <span className="tabular">{count}</span>
    </button>
  );
}
