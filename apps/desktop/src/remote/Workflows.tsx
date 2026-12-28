// Workflows on the phone: allowing one to start, answering what it asks, and what it does
import { ArrowUpRight, ChevronRight, CircleCheck, Clock, Network, Square, Workflow as Orchestrator } from "lucide-react";
import { createContext, useContext, useState } from "react";

import { AgentLogo, Spinner } from "@/components/agentLogo";
import { ASK_FRAME } from "@/components/pane/askParts";
import { TOOL_FRAME } from "@/components/pane/ToolCalls";
import {
  AccessPicker,
  agentDone,
  Code,
  CommandList,
  Elapsed,
  Fold,
  Limits,
  orderedTasks,
  phaseGroups,
  QuestionCard,
  STATE_LABEL,
  StatusMark,
  TaskMark,
  taskState,
  UltraGoal,
} from "@/components/pane/workflowParts";
import { StatusIcon } from "@/components/status";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import type { UltraTask, WorkflowAccess, WorkflowAgent } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { AskProps } from "./Asks";
import { useGo, useSend } from "./computers";
import type { RemoteSession, RemoteWorkflow } from "./feed";
import type { Failure, WorkflowAct } from "./send";
import { isRunning } from "./status";
import { Sheet } from "./ui";

/** The sessions this phone can open, by id */
export const Sessions = createContext<ReadonlyMap<string, RemoteSession>>(new Map());

function useAct(id: string, onFailure: (failure: Failure | null) => void) {
  const send = useSend();
  const [busy, setBusy] = useState(false);
  const act = async (what: WorkflowAct) => {
    setBusy(true);
    const failure = await send.workflow(id, what);
    onFailure(failure);
    setBusy(false);
    return failure;
  };
  return { busy, act };
}

export function WorkflowAsk({ workflow, operate, onFailure }: AskProps & { workflow: RemoteWorkflow }) {
  const t = useT();
  const { busy, act } = useAct(workflow.id, onFailure);
  const [access, setAccess] = useState<WorkflowAccess>(workflow.governance.access);
  const throwing = async (what: WorkflowAct) => {
    // Lets it be sent again. The reason is shown on the page
    if (await act(what)) throw new Error(t("remote.failed", { error: "" }));
  };
  if (workflow.question && operate)
    return (
      <QuestionCard
        key={workflow.question.question}
        title={workflow.title}
        question={workflow.question}
        className="max-h-none shrink-0"
        onAnswer={(answer) => throwing({ act: "answer", answer })}
        onStop={() => throwing({ act: "stop" })}
      />
    );
  const ultra = workflow.ultra ?? null;
  return (
    <div className={cn(ASK_FRAME, "shrink-0")}>
      <div className="flex items-start gap-2">
        <Network className="mt-0.5 size-4 shrink-0 text-permission" aria-hidden />
        <span className="min-w-0 font-medium wrap-anywhere">
          {workflow.question ? workflow.question.question : t("subagent.wfAskTitle", { title: workflow.title })}
        </span>
      </div>
      {!workflow.question && (
        <>
          <p className="text-xs text-muted-foreground">{t(ultra ? "subagent.wfUltraAsk" : "subagent.wfAsk")}</p>
          {ultra && <UltraGoal goal={ultra.goal} />}
          <span className="font-mono text-xs text-muted-foreground tabular">{t("subagent.wfConcurrency", { count: workflow.concurrency })}</span>
          <Limits workflow={workflow} profiles={workflow.governance.profiles} />
          <CommandList workflow={workflow} wrap />
          {operate && !workflow.cut && <AccessPicker value={access} onChange={setAccess} unrestricted={workflow.governance.access === "unrestricted"} />}
          {!ultra && (
            <div className="-mx-3">
              <Fold label={t("subagent.wfScript")}>{() => <Code text={workflow.script || "—"} />}</Fold>
              {workflow.inputs != null && <Fold label={t("subagent.wfInputs")}>{() => <Code text={JSON.stringify(workflow.inputs, null, 2)} />}</Fold>}
            </div>
          )}
          {operate && workflow.cut && <p className="text-xs text-muted-foreground">{t("remote.tooLong")}</p>}
          {operate && (
            <div className="flex flex-wrap items-center gap-1.5">
              {!workflow.cut && (
                <Button size="sm" disabled={busy} onClick={() => void act({ act: "allow", access })} className="h-10 min-w-24 px-4">
                  {t("subagent.wfAllow")}
                </Button>
              )}
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void act({ act: "deny" })} className="h-10 min-w-24 px-4">
                {t("subagent.wfDeny")}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** A workflow in the conversation, or in the session's details: how far it is. It opens its sheet */
export function WorkflowRow({ workflow, onOpen }: { workflow: RemoteWorkflow; onOpen: (id: string) => void }) {
  const t = useT();
  const done = workflow.agents.filter(agentDone).length;
  const count = workflow.agents.length;
  return (
    <button type="button" onClick={() => onOpen(workflow.id)} className={cn(TOOL_FRAME, "block w-full text-left text-xs active:bg-accent")}>
      <span className="flex min-h-10 min-w-0 items-center gap-2 px-2.5 py-2">
        <Network className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 grow truncate font-medium">{workflow.title}</span>
        <StatusMark status={workflow.status} />
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      </span>
      {count > 0 && (
        <span className="flex min-w-0 flex-col gap-1.5 border-t px-2.5 py-2">
          <span
            role="progressbar"
            aria-label={t("subagent.wfProgress")}
            aria-valuenow={done}
            aria-valuemin={0}
            aria-valuemax={count}
            className="block h-1 overflow-hidden rounded-sm bg-muted"
          >
            <span className="block h-full bg-foreground" style={{ width: `${Math.round((done / count) * 100)}%` }} />
          </span>
          <span className="flex min-w-0 items-center gap-3 text-muted-foreground">
            {workflow.status === "running" && workflow.phase && <span className="truncate text-foreground">{workflow.phase}</span>}
            <span className="ml-auto shrink-0 font-mono tabular">{t("subagent.wfSessionsDone", { done, count })}</span>
          </span>
        </span>
      )}
    </button>
  );
}

/** Everything the phone knows of one workflow */
export function WorkflowSheet({ workflow, onClose, operate, onFailure }: AskProps & { workflow: RemoteWorkflow | null; onClose: () => void }) {
  return (
    <Sheet title={workflow?.title ?? ""} open={workflow !== null} onClose={onClose}>
      {workflow && <Details workflow={workflow} operate={operate} onFailure={onFailure} />}
    </Sheet>
  );
}

function Details({ workflow, operate, onFailure }: AskProps & { workflow: RemoteWorkflow }) {
  const t = useT();
  const { busy, act } = useAct(workflow.id, onFailure);
  const running = workflow.status === "running";
  const ultra = workflow.ultra ?? null;
  const starts = workflow.agents.flatMap((a) => (a.started_at === null ? [] : [a.started_at]));
  const start = starts.length ? Math.min(...starts) : null;
  return (
    <div className="flex flex-col text-xs">
      <div className="flex min-h-11 items-center gap-3 px-2.5">
        <StatusMark status={workflow.status} />
        {start !== null && <Elapsed start={start} end={running ? null : (workflow.finished_at ?? start)} className="font-mono text-muted-foreground tabular" />}
        <span className="grow" />
        {running && operate && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void act({ act: "stop" })}
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-md px-3 text-error hover:bg-accent active:bg-accent disabled:opacity-50"
          >
            <Square className="size-2.5 fill-current" aria-hidden />
            {t("subagent.wfStop")}
          </button>
        )}
      </div>
      {workflow.error && <p className="border-t px-2.5 py-2 whitespace-pre-wrap wrap-anywhere text-error">{workflow.error}</p>}
      {ultra ? (
        <Plan workflow={workflow} />
      ) : (
        phaseGroups(workflow).map((group, i) => (
          <section key={i} className="border-t py-1">
            {group.name && (
              <h3 className="flex items-center gap-2 px-2.5 pt-1 pb-0.5">
                <span className="min-w-0 grow truncate font-medium">{group.name}</span>
                {group.agents.length > 0 && (
                  <span className="shrink-0 font-mono text-muted-foreground tabular">
                    {t("subagent.wfAgentsDone", { done: group.agents.filter(agentDone).length, count: group.agents.length })}
                  </span>
                )}
              </h3>
            )}
            {group.agents.map((agent) => (
              <AgentRow key={agent.session} agent={agent} />
            ))}
          </section>
        ))
      )}
      <div className="border-t px-2.5 py-2">
        <Limits workflow={workflow} profiles={workflow.governance.profiles} withAccess />
      </div>
      {ultra && <Fold label={t("subagent.wfGoal")}>{() => <UltraGoal goal={ultra.goal} />}</Fold>}
      {workflow.log.length > 0 && <Fold label={t("subagent.wfLog")}>{() => <Code text={workflow.log.join("\n")} />}</Fold>}
      {/* The computer sends it as text, already cut to what a phone shows */}
      {typeof workflow.result === "string" && <Fold label={t("subagent.wfResult")}>{() => <Code text={workflow.result as string} />}</Fold>}
    </div>
  );
}

/** A row that opens a session, when this phone can */
function OpenRow({ session, children }: { session: string | null; children: React.ReactNode }) {
  const go = useGo();
  const known = useContext(Sessions).has(session ?? "");
  return (
    <button
      type="button"
      disabled={!known}
      onClick={() => session && go({ page: "session", session })}
      className="flex min-h-10 w-full min-w-0 items-center gap-2 rounded-md px-2.5 py-1 text-left enabled:hover:bg-accent enabled:active:bg-accent"
    >
      {children}
      {known && <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
    </button>
  );
}

function AgentRow({ agent }: { agent: WorkflowAgent }) {
  const t = useT();
  const session = useContext(Sessions).get(agent.session);
  const queued = agent.session.startsWith("pending:");
  const busy = !queued && !!session && isRunning(session.status);
  return (
    <OpenRow session={agent.session}>
      {queued ? (
        <Clock className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("subagent.wfWaiting")} />
      ) : session && (busy || session.status === "error") ? (
        <StatusIcon status={session.status} />
      ) : agentDone(agent) ? (
        <CircleCheck className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("subagent.wfStatusDone")} />
      ) : (
        <Spinner className="size-3.5 shrink-0 text-working" aria-label={t("status.working")} />
      )}
      <span className="min-w-0 grow truncate">{agent.title || agent.prompt}</span>
      <AgentLogo agent={session?.agent ?? agent.profile} className="size-3" />
      {agent.started_at !== null && !queued && (
        <Elapsed
          start={agent.started_at}
          end={agent.finished_at ?? (busy ? null : (session?.updated_at ?? agent.started_at))}
          className="shrink-0 font-mono text-muted-foreground tabular"
        />
      )}
    </OpenRow>
  );
}

function Plan({ workflow }: { workflow: RemoteWorkflow }) {
  const t = useT();
  const sessions = useContext(Sessions);
  const ultra = workflow.ultra!;
  const running = workflow.status === "running";
  const { open, finished } = orderedTasks(ultra.tasks, running);
  const lead = ultra.orchestrator ? sessions.get(ultra.orchestrator) : undefined;
  const row = (task: UltraTask) => {
    const state = taskState(task, ultra.tasks, running);
    return (
      <OpenRow key={task.id} session={task.session}>
        <TaskMark state={state} />
        <span className={cn("min-w-0 grow truncate", state === "skipped" && "text-muted-foreground")}>{task.title}</span>
        <span className="shrink-0 text-muted-foreground">{t(STATE_LABEL[state])}</span>
      </OpenRow>
    );
  };
  return (
    <section className="border-t py-1">
      <OpenRow session={ultra.orchestrator}>
        <Orchestrator className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 grow truncate font-medium">{t("subagent.wfOrchestratorRow")}</span>
        {lead && running && <StatusIcon status={lead.status} />}
      </OpenRow>
      {ultra.tasks.length === 0 && running && <p className="px-2.5 py-1 text-muted-foreground">{t("subagent.wfPlanEmpty")}</p>}
      {open.map(row)}
      {finished.map(row)}
    </section>
  );
}
