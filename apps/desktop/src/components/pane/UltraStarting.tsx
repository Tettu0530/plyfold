// An Ultra Workflow whose session is still starting: the same screen as its request (UltraPane), with a line that says
// so where the choice will be, so nothing moves when the request takes its place
import { Workflow } from "lucide-react";

import { useT } from "@/i18n";
import { ultraTitleOf } from "@/lib/ultraTitle";
import type { UltraRequest, WorkflowRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { Spinner } from "../icons";
import { DEFAULT_CONCURRENCY, MAX_SESSIONS } from "./ultraForm";
import { GovernanceLimits } from "./WorkflowGovernance";
import { OrchestratorProfile } from "./WorkflowPlan";
import { CommandList } from "./workflowParts";

/** What was asked for, as the record it is about to become; the engine's defaults where nothing was set */
function recordOf(request: UltraRequest): WorkflowRecord {
  return {
    id: "",
    session_id: "",
    title: ultraTitleOf(request),
    script: "",
    inputs: null,
    profile: null,
    concurrency: request.concurrency ?? DEFAULT_CONCURRENCY,
    status: "pending",
    phase: null,
    log: [],
    agents: [],
    result: null,
    error: null,
    created_at: 0,
    finished_at: null,
    governance: {
      access: request.access ?? "full_access",
      profiles: request.profiles ?? [],
      max_sessions: request.max_sessions ?? MAX_SESSIONS,
      budget_tokens: request.budget_tokens ?? null,
      commands: request.commands ?? [],
    },
    audit: [],
    tokens: 0,
    ultra: {
      goal: request.goal,
      orchestrator_profile: request.profile ?? "",
      orchestrator: null,
      tasks: [],
      deadline_at: null,
      restarts: 0,
      wakes: 0,
      nudges: 0,
    },
  };
}

export function UltraStarting({ index, request }: { index: number; request: UltraRequest }) {
  const t = useT();
  const focused = useStore((s) => s.focusedPane === index && s.paneCount > 1);
  const workflow = recordOf(request);
  return (
    <section
      aria-label={t("pane.label", { n: index + 1, title: workflow.title })}
      aria-busy
      onMouseDown={() => useStore.getState().focusPane(index)}
      className={cn("@container flex min-h-0 min-w-0 flex-col", focused && "bg-foreground/[0.01]")}
    >
      <div className="flex h-11 shrink-0 items-center gap-3 border-b px-4 text-xs">
        <Workflow className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <h2 className="m-0 min-w-0 grow truncate text-sm font-medium text-foreground" title={workflow.title}>
          {workflow.title}
        </h2>
      </div>
      <div className="min-h-0 grow overflow-y-auto px-4 py-6">
        <div className="mx-auto flex w-full max-w-xl flex-col gap-5 text-xs">
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground">{t("subagent.wfGoal")}</span>
            <p className="m-0 text-sm whitespace-pre-wrap wrap-anywhere text-foreground">{request.goal}</p>
          </div>
          <p className="m-0 text-muted-foreground">{t("subagent.wfUltraAsk")}</p>
          <div className="flex flex-col gap-1.5">
            <span className="text-muted-foreground">
              <OrchestratorProfile ultra={workflow.ultra!} />
            </span>
            <span className="font-mono text-muted-foreground tabular">{t("subagent.wfConcurrency", { count: workflow.concurrency })}</span>
            <GovernanceLimits workflow={workflow} withAccess />
          </div>
          <CommandList workflow={workflow} wrap />
          <p role="status" className="m-0 flex h-7 items-center gap-2 text-foreground">
            <Spinner className="size-3.5 shrink-0 text-working" aria-hidden />
            {t("subagent.wfStarting")}
          </p>
        </div>
      </div>
    </section>
  );
}
