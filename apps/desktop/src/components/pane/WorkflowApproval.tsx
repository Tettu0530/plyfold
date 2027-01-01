// A workflow run waiting to be allowed, asked like a tool permission: above the composer, until the person allows or
// declines it. The transcript card shows the same request
import { useCallback, useState } from "react";
import { ChevronRight, Network } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { Keys } from "../Keys";
import { ASK_FRAME } from "./askParts";
import { newestPending, openWorkflowPanel } from "./WorkflowCard";
import { GovernanceLimits } from "./WorkflowGovernance";
import { OrchestratorProfile } from "./WorkflowPlan";
import type { WorkflowAccess, WorkflowRecord } from "@/lib/types";
import { AccessPicker, CommandList, UltraGoal } from "./workflowParts";

export function WorkflowApproval({ sessionId }: { sessionId: string }) {
  const id = useStore((s) => newestPending(s, sessionId));
  const workflow = useStore((s) => (id ? s.workflows[id] : undefined));
  if (!workflow) return null;
  return <WorkflowApprovalCard key={workflow.id} sessionId={sessionId} workflow={workflow} />;
}

function WorkflowApprovalCard({ sessionId, workflow }: { sessionId: string; workflow: WorkflowRecord }) {
  const t = useT();
  const [showScript, setShowScript] = useState(false);
  const [showInputs, setShowInputs] = useState(false);
  // The profile plyfold.agent uses when a call names none: the request's, else this session's
  const defaultProfile = useStore((s) => {
    const name = workflow.profile || s.records[sessionId]?.profile || null;
    return name ? s.profiles.find((p) => p.name === name)?.label || name : null;
  });
  const [access, setAccess] = useState<WorkflowAccess | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const focusAllow = useCallback((button: HTMLButtonElement | null) => button?.focus({ preventScroll: true }), []);
  // An Ultra Workflow has a goal and an orchestrator instead of a script
  const ultra = workflow.ultra ?? null;

  const act = (allow: boolean) => {
    setBusy(true);
    setError(null);
    (allow
      ? api.approveWorkflow(workflow.id, access ?? workflow.governance.access).then(() => openWorkflowPanel(sessionId, workflow.id))
      : api.denyWorkflow(workflow.id)
    )
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="w-full" role="alertdialog" aria-label={t("subagent.wfRequested")}>
      <div className={ASK_FRAME}>
        <div className="flex max-h-[min(16rem,35dvh)] min-w-0 flex-col gap-2 overflow-y-auto overscroll-contain">
          <div className="flex shrink-0 items-start gap-2">
            <Network className="mt-0.5 size-4 shrink-0 text-permission" aria-hidden />
            <span className="min-w-0 font-medium wrap-anywhere">{t("subagent.wfAskTitle", { title: workflow.title })}</span>
          </div>
          <p className="m-0 text-xs text-muted-foreground">{t(ultra ? "subagent.wfUltraAsk" : "subagent.wfAsk")}</p>
          {ultra && <UltraGoal goal={ultra.goal} />}
          <span className="flex flex-wrap gap-x-3 font-mono text-xs text-muted-foreground tabular">
            <span>{t("subagent.wfConcurrency", { count: workflow.concurrency })}</span>
            {ultra ? <OrchestratorProfile ultra={ultra} /> : defaultProfile && <span>{t("subagent.wfDefaultProfile", { profile: defaultProfile })}</span>}
          </span>
          <GovernanceLimits workflow={workflow} />
          <CommandList workflow={workflow} />
          <AccessPicker value={access ?? workflow.governance.access} onChange={setAccess} />
          {!ultra && (
            <button
              type="button"
              aria-expanded={showScript}
              onClick={() => setShowScript((v) => !v)}
              className="flex w-fit items-center gap-1 rounded-md px-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ChevronRight className={cn("size-3.5 transition-transform motion-reduce:transition-none", showScript && "rotate-90")} aria-hidden />
              {t("subagent.wfScript")}
            </button>
          )}
          {!ultra && workflow.inputs != null && (
            <>
              <button
                type="button"
                aria-expanded={showInputs}
                onClick={() => setShowInputs((v) => !v)}
                className="flex w-fit items-center gap-1 rounded-md px-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <ChevronRight className={cn("size-3.5 transition-transform motion-reduce:transition-none", showInputs && "rotate-90")} aria-hidden />
                {t("subagent.wfInputs")}
              </button>
              {showInputs && (
                <pre className="m-0 max-h-48 shrink-0 overflow-auto rounded-lg bg-background px-2.5 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap">
                  {JSON.stringify(workflow.inputs, null, 2)}
                </pre>
              )}
            </>
          )}
          {!ultra && showScript && (
            <pre className="m-0 shrink-0 rounded-lg bg-background px-2.5 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap">
              {workflow.script || "—"}
            </pre>
          )}
          {error && <p className="m-0 text-xs wrap-anywhere text-error">{error}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" ref={focusAllow} disabled={busy} onClick={() => act(true)} className="h-7 gap-1.5 px-2.5">
            {t("subagent.wfAllow")}
            <Keys keys={["enter"]} onPrimary />
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act(false)} className="h-7 px-2.5">
            {t("subagent.wfDeny")}
          </Button>
        </div>
      </div>
    </div>
  );
}
