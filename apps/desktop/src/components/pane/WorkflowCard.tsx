// Workflows: in the asking session's transcript the run_workflow call becomes a card that asks the person to allow the
// script and then points to the side panel, where the workflow shows its phases, sessions, log and result
import { memo, useEffect, useState } from "react";
import {
  ArrowUpRight,
  Braces,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleX,
  Clock,
  FilePen,
  FileText,
  MessageCircleQuestionMark,
  Network,
  PanelRight,
  RotateCcw,
  ShieldQuestion,
  Square,
  Wrench,
} from "lucide-react";

import { useT, type MessageKey } from "@/i18n";
import { api } from "@/lib/api";
import { seconds } from "@/lib/format";
import type { ToolActivity, WorkflowAccess, WorkflowAgent, WorkflowRecord, WorkflowStatus } from "@/lib/types";
import { useVisible } from "@/lib/visibility";
import { cn } from "@/lib/utils";
import { isBusyStatus, useStore, workflowIdsOf } from "@/state/store";
import type { ToolCall } from "@/state/transcript";
import { mailboxTool } from "@/lib/mailboxTool";
import { agentName, ProviderLogo, Spinner, StatusIcon } from "../icons";
import { TOOL_ICONS } from "./ToolCalls";
import { useNow } from "./useNow";
import { AccessPicker, AuditList, CommandList, GovernanceLimits, StateList } from "./WorkflowGovernance";
import { OrchestratorProfile, UltraGoal, UltraPlan } from "./WorkflowPlan";

/** Plyfold's run_workflow tool, however the agent names its MCP tools */
export function isWorkflowCall(tool: Pick<ToolCall, "toolName" | "title">): boolean {
  const name = mailboxTool(tool);
  return name === "run_workflow" || name === "run_ultra_workflow";
}

/** The workflow a run_workflow call asked for, from the tool's result ({"workflow": ...}); null until it has answered */
export function requestedWorkflow(result: string): string | null {
  const text = result.trim();
  const start = text.indexOf("{");
  if (start < 0) return null;
  try {
    const value = JSON.parse(text.slice(start)) as { workflow?: unknown };
    return typeof value.workflow === "string" ? value.workflow : null;
  } catch {
    return null;
  }
}

const STATUS_KEY = {
  pending: "subagent.wfStatusPending",
  running: "subagent.wfStatusRunning",
  done: "subagent.wfStatusDone",
  failed: "subagent.wfStatusFailed",
  stopped: "subagent.wfStatusStopped",
  denied: "subagent.wfStatusDenied",
} as const;

export function StatusMark({ status }: { status: WorkflowStatus }) {
  const t = useT();
  const icon =
    status === "pending" ? (
      <ShieldQuestion className="size-3.5 text-permission" aria-hidden />
    ) : status === "running" ? (
      <Spinner className="size-3.5 text-working" aria-hidden />
    ) : status === "failed" ? (
      <CircleX className="size-3.5 text-error" aria-hidden />
    ) : status === "done" ? (
      <CircleCheck className="size-3.5 text-muted-foreground" aria-hidden />
    ) : status === "stopped" ? (
      <Square className="size-3 text-muted-foreground" aria-hidden />
    ) : (
      <Circle className="size-3.5 text-muted-foreground" aria-hidden />
    );
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1 text-xs",
        status === "failed" ? "text-error" : status === "pending" ? "text-permission" : "text-muted-foreground",
      )}
    >
      {icon}
      {t(STATUS_KEY[status])}
    </span>
  );
}

/** A section that opens on click: the script, the log, the result */
function Fold({ label, children, defaultOpen = false }: { label: string; children: () => React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border-t">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent"
      >
        <ChevronRight className={cn("size-3.5 shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} aria-hidden />
        {label}
      </button>
      {/* Built only when open: a log or result can be long */}
      {open && <div className="px-2.5 pt-1 pb-2">{children()}</div>}
    </div>
  );
}

function Code({ text }: { text: string }) {
  return <pre className="m-0 max-h-72 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap text-foreground">{text}</pre>;
}

/** Show a workflow in the session's side panel */
export function openWorkflowPanel(sessionId: string, workflowId: string) {
  useStore.getState().openSidePanel(sessionId, { tab: "workflow", workflowId, sessionId: null });
}

const agentDone = (a: WorkflowAgent) => !a.session.startsWith("pending:") && a.finished_at !== null;

interface Group {
  name: string | null;
  agents: WorkflowAgent[];
}

/** The agents by the phase they were called in, phases in the order they began; the current phase even before its first agent */
export function phaseGroups(workflow: Pick<WorkflowRecord, "agents" | "phase" | "status">): Group[] {
  const groups: Group[] = [];
  for (const agent of workflow.agents) {
    const last = groups.at(-1);
    if (last && last.name === agent.phase) last.agents.push(agent);
    else groups.push({ name: agent.phase, agents: [agent] });
  }
  if (workflow.status === "running" && workflow.phase && groups.at(-1)?.name !== workflow.phase) groups.push({ name: workflow.phase, agents: [] });
  return groups;
}

/** Tool use of the workflow's sessions: read now, again every few seconds while it runs and can be seen (new sessions
 * show up at the next read) */
function useActivity(id: string, running: boolean, any: boolean): Record<string, ToolActivity> {
  const [activity, setActivity] = useState<Record<string, ToolActivity>>({});
  const visible = useVisible();
  useEffect(() => {
    if (!any || !visible) return;
    let live = true;
    const load = () =>
      api
        .workflowActivity(id)
        .then((a) => live && setActivity(a))
        .catch(() => {});
    void load();
    const timer = running ? setInterval(load, 3000) : undefined;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [id, running, any, visible]);
  return activity;
}

/**
 * Time from `start` to `end`, or to now while `end` is null. Its own clock, so only this text redraws as it ticks:
 * tenths for its first minute, then seconds
 */
function Elapsed({ start, end, className }: { start: number; end: number | null; className?: string }) {
  const now = useNow(end === null, start);
  return <span className={className}>{seconds(Math.max(0, (end ?? now) - start))}</span>;
}

/** Each event brings new objects: an agent counts as changed only when what it holds did */
const sameAgent = (a: WorkflowAgent, b: WorkflowAgent) => a === b || JSON.stringify(a) === JSON.stringify(b);
const NO_OPEN = () => {};

const PhaseGroup = memo(
  function PhaseGroup({
    group,
    onOpen,
    activity,
    current,
  }: {
    group: Group;
    onOpen: (session: string) => void;
    activity: Record<string, ToolActivity>;
    current: boolean;
  }) {
    const t = useT();
    const starts = group.agents.map((a) => a.started_at).filter((v): v is number => v !== null);
    const done = group.agents.filter(agentDone).length;
    const finished = group.agents.length > 0 && done === group.agents.length;
    const start = starts.length ? Math.min(...starts) : null;
    const end = finished ? Math.max(...group.agents.map((a) => a.finished_at ?? 0)) : null;
    return (
      <div className="border-t">
        {(group.name || current) && (
          <div className="flex min-w-0 items-center gap-2 px-2.5 pt-2 pb-1 text-muted-foreground">
            <span className="min-w-0 grow truncate font-medium text-foreground">{group.name ?? t("subagent.wfNoPhase")}</span>
            {group.agents.length > 0 && <span className="shrink-0 font-mono tabular">{t("subagent.wfAgentsDone", { done, count: group.agents.length })}</span>}
            {start !== null && <Elapsed start={start} end={end} className="shrink-0 font-mono tabular" />}
          </div>
        )}
        {group.agents.length > 0 && (
          <ul className="m-0 flex list-none flex-col p-0 px-1 pb-1">
            {group.agents.map((agent) => (
              <AgentRow key={agent.session} agent={agent} onOpen={onOpen} activity={activity[agent.session]} />
            ))}
          </ul>
        )}
      </div>
    );
  },
  (a, b) =>
    a.onOpen === b.onOpen &&
    a.activity === b.activity &&
    a.current === b.current &&
    a.group.name === b.group.name &&
    a.group.agents.length === b.group.agents.length &&
    a.group.agents.every((agent, i) => sameAgent(agent, b.group.agents[i])),
);

/** Labels for ACP tool kinds (read, edit, execute, ...); other kinds read as "Other" */
export const TOOL_KIND_KEY: Record<string, MessageKey> = {
  read: "subagent.wfKindRead",
  edit: "subagent.wfKindEdit",
  delete: "subagent.wfKindDelete",
  move: "subagent.wfKindMove",
  search: "subagent.wfKindSearch",
  execute: "subagent.wfKindExecute",
  fetch: "subagent.wfKindFetch",
  think: "subagent.wfKindThink",
};

/** Profile, model and effort of an agent's session: what it runs as now, else what the program asked for */
function useAgentLine(agent: WorkflowAgent) {
  const id = agent.session;
  const record = useStore((s) => s.records[id]);
  const profileLabel = useStore((s) => s.profiles.find((p) => p.name === agent.profile)?.label || null);
  const current = (category: "model" | "thought_level") => (s: ReturnType<typeof useStore.getState>) => {
    const option = s.sessions[id]?.info?.config.find((o) => o.category === category);
    return option?.choices.find((c) => c.value === option.current)?.name ?? option?.current ?? null;
  };
  const model = useStore(current("model"));
  const effort = useStore(current("thought_level"));
  const agentKind = record?.agent ?? agent.profile;
  const profile = agent.profile === agentKind ? agentName(agentKind) : profileLabel || agent.profile;
  return { agent: agentKind, profile, model: model ?? agent.model, effort: effort ?? agent.effort, record };
}

const AgentRow = memo(
  function AgentRow({ agent, onOpen, activity }: { agent: WorkflowAgent; onOpen: (session: string) => void; activity?: ToolActivity }) {
    const t = useT();
    const [open, setOpen] = useState(false);
    const line = useAgentLine(agent);
    const queued = agent.session.startsWith("pending:");
    const record = line.record;
    const busy = !queued && !!record && isBusyStatus(record.status);
    // Running until its turn ends; a session that stopped otherwise ends at its last activity
    const end = agent.finished_at ?? (busy ? null : (record?.updated_at ?? null));
    const toolCount = activity ? Object.values(activity.tools).reduce((a, b) => a + b, 0) : 0;
    return (
      <li className="rounded-md">
        <div className="@container flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 hover:bg-accent">
          <button
            type="button"
            aria-expanded={open}
            aria-label={t("subagent.wfDetails", { title: agent.title })}
            onClick={() => setOpen((o) => !o)}
            className="flex min-w-0 grow items-center gap-2 text-left"
          >
            <ChevronRight
              className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none", open && "rotate-90")}
              aria-hidden
            />
            {queued ? (
              <Clock className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("subagent.wfWaiting")} />
            ) : record && (busy || record.status === "error") ? (
              <StatusIcon status={record.status} className="size-3.5 shrink-0" />
            ) : (
              <CircleCheck className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("subagent.wfStatusDone")} />
            )}
            <span className="min-w-16 grow truncate text-foreground">{agent.title || agent.prompt}</span>
            {/* In a narrow panel the title keeps the room: model and effort go first, then the profile name (all stay in the tooltip) */}
            <span
              title={[line.profile, line.model, line.effort].filter(Boolean).join(" ")}
              className="flex shrink-0 items-center gap-1.5 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
            >
              <ProviderLogo agent={line.agent} className="size-3" />
              <span className="hidden max-w-28 truncate @xs:inline">{line.profile}</span>
              {line.model && <span className="hidden max-w-28 truncate font-mono @sm:inline">{line.model}</span>}
              {line.effort && <span className="hidden font-mono @sm:inline">{line.effort}</span>}
            </span>
            {toolCount > 0 && (
              <span
                className="flex shrink-0 items-center gap-0.5 font-mono text-muted-foreground tabular"
                title={t("subagent.wfToolUses", { count: toolCount })}
              >
                <Wrench className="size-3" aria-hidden />
                {toolCount}
              </span>
            )}
            <FollowUps agent={agent} />
            <span className="w-12 shrink-0 text-right font-mono text-muted-foreground tabular">
              {queued ? t("subagent.wfWaiting") : agent.started_at !== null ? <Elapsed start={agent.started_at} end={end} /> : "—"}
            </span>
          </button>
          {!queued && (
            <button
              type="button"
              onClick={() => onOpen(agent.session)}
              aria-label={t("subagent.wfOpen", { title: agent.title })}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <ArrowUpRight className="size-3.5" aria-hidden />
            </button>
          )}
        </div>
        {open && <AgentDetails agent={agent} activity={activity} />}
      </li>
    );
  },
  (a, b) => a.onOpen === b.onOpen && a.activity === b.activity && sameAgent(a.agent, b.agent),
);

/** The follow-ups Plyfold sent a session on its own: re-asks for the schema and retries after a failed turn. Only
 * those it took show, as an icon and a count; the sentence is in the tooltip and the details */
function FollowUps({ agent }: { agent: WorkflowAgent }) {
  const t = useT();
  const reasks = agent.reasks ?? 0;
  const retries = agent.retries ?? 0;
  return (
    <>
      {retries > 0 && (
        <span className="flex shrink-0 items-center gap-0.5 font-mono text-muted-foreground tabular" title={t("subagent.wfRetries", { count: retries })}>
          <RotateCcw className="size-3" aria-hidden />
          {retries}
        </span>
      )}
      {reasks > 0 && (
        <span className="flex shrink-0 items-center gap-0.5 font-mono text-muted-foreground tabular" title={t("subagent.wfReasks", { count: reasks })}>
          <Braces className="size-3" aria-hidden />
          {reasks}
        </span>
      )}
    </>
  );
}

function AgentDetails({ agent, activity }: { agent: WorkflowAgent; activity?: ToolActivity }) {
  const t = useT();
  const kinds = Object.entries(activity?.tools ?? {}).sort((a, b) => b[1] - a[1]);
  const reasks = agent.reasks ?? 0;
  const retries = agent.retries ?? 0;
  return (
    <div className="flex flex-col gap-2 py-1 pr-2 pb-2 pl-8">
      <div className="flex flex-col gap-1">
        <span className="text-muted-foreground">{t("subagent.wfPrompt")}</span>
        <p className="m-0 max-h-40 overflow-auto rounded-md bg-muted p-2 wrap-anywhere whitespace-pre-wrap text-foreground">{agent.prompt || "—"}</p>
      </div>
      {(retries > 0 || reasks > 0) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
          {retries > 0 && (
            <span className="flex items-center gap-1">
              <RotateCcw className="size-3" aria-hidden />
              {t("subagent.wfRetries", { count: retries })}
            </span>
          )}
          {reasks > 0 && (
            <span className="flex items-center gap-1">
              <Braces className="size-3" aria-hidden />
              {t("subagent.wfReasks", { count: reasks })}
            </span>
          )}
        </div>
      )}
      {activity && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
          {kinds.length === 0 && <span>{t("subagent.wfNoTools")}</span>}
          {kinds.map(([kind, count]) => {
            const Icon = TOOL_ICONS[kind] ?? Wrench;
            return (
              <span key={kind} className="flex items-center gap-1">
                <Icon className="size-3" aria-hidden />
                {t(TOOL_KIND_KEY[kind] ?? "subagent.wfKindOther")}
                <span className="font-mono text-foreground tabular">{count}</span>
              </span>
            );
          })}
          {activity.read > 0 && (
            <span className="flex items-center gap-1">
              <FileText className="size-3" aria-hidden />
              {t("subagent.wfFilesRead", { count: activity.read })}
            </span>
          )}
          {activity.written > 0 && (
            <span className="flex items-center gap-1">
              <FilePen className="size-3" aria-hidden />
              {t("subagent.wfFilesWritten", { count: activity.written })}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A workflow: in the transcript its header, the request to allow it, and a way to the side panel; in the side panel
 * (`full`) its phases, agents, log and result as well
 */
export function WorkflowCard({
  workflow,
  parentId,
  full = false,
  onOpenAgent,
}: {
  workflow: WorkflowRecord;
  parentId: string;
  full?: boolean;
  onOpenAgent?: (session: string) => void;
}) {
  const t = useT();
  const [script, setScript] = useState(workflow.script);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [access, setAccess] = useState<WorkflowAccess | null>(null);
  useEffect(() => {
    if (workflow.script) setScript(workflow.script);
  }, [workflow.script]);

  const act = (call: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    call()
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };
  const pending = workflow.status === "pending";
  const running = workflow.status === "running";
  const activity = useActivity(workflow.id, running, full && workflow.agents.length > 0);
  const firstStart = Math.min(...workflow.agents.map((a) => a.started_at ?? Infinity));
  const since = Number.isFinite(firstStart) ? firstStart : null;
  const done = workflow.agents.filter((a) => agentDone(a)).length;
  const ultra = workflow.ultra ?? null;

  return (
    <div className="overflow-hidden rounded-[10px] border bg-card text-xs">
      <div className="flex min-w-0 items-center gap-2 px-2.5 py-2">
        <Network className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 grow truncate font-medium text-foreground">{workflow.title}</span>
        {full && workflow.agents.length > 0 && (
          <span className="shrink-0 font-mono text-muted-foreground tabular">{t("subagent.wfAgentsDone", { done, count: workflow.agents.length })}</span>
        )}
        {since !== null && (
          <Elapsed start={since} end={running ? null : (workflow.finished_at ?? since)} className="shrink-0 font-mono text-muted-foreground tabular" />
        )}
        <StatusMark status={workflow.status} />
        {/* Stopping lives in the side panel, next to the sessions it stops */}
        {running && full && (
          <button
            type="button"
            disabled={busy}
            onClick={() => act(() => api.stopWorkflow(workflow.id))}
            className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-error hover:bg-accent disabled:opacity-50"
          >
            <Square className="size-2.5 fill-current" aria-hidden />
            {t("subagent.wfStop")}
          </button>
        )}
      </div>

      {running && workflow.question && (
        <div className="flex min-w-0 items-start gap-2 border-t px-2.5 py-2" role="status">
          <MessageCircleQuestionMark className="mt-0.5 size-3.5 shrink-0 text-permission" aria-hidden />
          <span className="min-w-0">
            <span className="block text-permission">{t("subagent.wfQuestionWaiting")}</span>
            <span className="block text-foreground whitespace-pre-wrap wrap-anywhere">{workflow.question.question}</span>
          </span>
        </div>
      )}

      {pending && full && (
        <div className="flex flex-col gap-2 border-t px-2.5 py-2">
          <p className="m-0 text-muted-foreground">{t(ultra ? "subagent.wfUltraAsk" : "subagent.wfAsk")}</p>
          {ultra && <UltraGoal goal={ultra.goal} />}
          <span className="flex flex-wrap gap-x-3 font-mono text-muted-foreground tabular">
            <span>{t("subagent.wfConcurrency", { count: workflow.concurrency })}</span>
            {ultra && <OrchestratorProfile ultra={ultra} />}
          </span>
          <GovernanceLimits workflow={workflow} />
          <CommandList workflow={workflow} />
          <AccessPicker value={access ?? workflow.governance.access} onChange={setAccess} />
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await api.approveWorkflow(workflow.id, access ?? workflow.governance.access);
                  openWorkflowPanel(parentId, workflow.id);
                })
              }
              className="h-7 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {t("subagent.wfAllow")}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => act(() => api.denyWorkflow(workflow.id))}
              className="h-7 rounded-lg border px-3 text-xs text-foreground hover:bg-accent disabled:opacity-50"
            >
              {t("subagent.wfDeny")}
            </button>
          </div>
        </div>
      )}
      {pending && full && !ultra && (
        <Fold label={t("subagent.wfScript")} defaultOpen>
          {() => <Code text={script || "—"} />}
        </Fold>
      )}
      {pending && full && !ultra && workflow.inputs != null && (
        <Fold label={t("subagent.wfInputs")}>{() => <Code text={JSON.stringify(workflow.inputs, null, 2)} />}</Fold>
      )}

      {!pending && !full && workflow.agents.length > 0 && (
        <div className="flex min-w-0 flex-col gap-1.5 border-t px-2.5 py-2">
          <span
            role="progressbar"
            aria-label={t("subagent.wfProgress")}
            aria-valuenow={done}
            aria-valuemin={0}
            aria-valuemax={workflow.agents.length}
            className="block h-1 overflow-hidden rounded-sm bg-muted"
          >
            <span className="block h-full bg-foreground" style={{ width: `${Math.round((done / workflow.agents.length) * 100)}%` }} />
          </span>
          <span className="flex min-w-0 items-center gap-3 text-muted-foreground">
            {running && workflow.phase && (
              <span className="flex min-w-0 items-center gap-1.5">
                {t("subagent.wfCurrentPhase")}
                <span className="truncate text-foreground">{workflow.phase}</span>
              </span>
            )}
            <span className="ml-auto shrink-0 font-mono tabular">{t("subagent.wfSessionsDone", { done, count: workflow.agents.length })}</span>
          </span>
        </div>
      )}
      {!pending && !full && (
        <div className="flex min-w-0 items-center gap-2 border-t px-2.5 py-1.5">
          <span className="grow" />
          <button
            type="button"
            onClick={() => openWorkflowPanel(parentId, workflow.id)}
            className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-foreground hover:bg-accent"
          >
            <PanelRight className="size-3.5" aria-hidden />
            {t("subagent.wfShowDetails")}
          </button>
        </div>
      )}

      {/* An Ultra Workflow: the orchestrator and the plan take the place of phases; every session it started, a
          task's earlier runs included, stays one fold away */}
      {!pending && full && ultra && workflow.status !== "denied" && <UltraPlan workflow={workflow} onOpen={onOpenAgent} />}
      {!pending && full && ultra && <Fold label={t("subagent.wfGoal")}>{() => <UltraGoal goal={ultra.goal} />}</Fold>}
      {!pending && full && ultra && workflow.agents.length > 0 && (
        <Fold label={t("subagent.wfSessions", { count: workflow.agents.length })}>
          {() => (
            <ul className="m-0 flex list-none flex-col p-0">
              {workflow.agents.map((agent) => (
                <AgentRow key={agent.session} agent={agent} onOpen={onOpenAgent ?? NO_OPEN} activity={activity[agent.session]} />
              ))}
            </ul>
          )}
        </Fold>
      )}
      {!pending &&
        full &&
        !ultra &&
        phaseGroups(workflow).map((group, i) => (
          <PhaseGroup
            key={`${i}-${group.name ?? ""}`}
            group={group}
            onOpen={onOpenAgent ?? NO_OPEN}
            activity={activity}
            current={running && group.name === workflow.phase}
          />
        ))}

      {!pending && full && workflow.status !== "denied" && (
        <div className="border-t px-2.5 py-1.5">
          <GovernanceLimits workflow={workflow} withAccess />
        </div>
      )}
      {full && workflow.state && Object.keys(workflow.state).length > 0 && (
        <Fold label={t("subagent.wfState")}>{() => <StateList state={workflow.state ?? {}} />}</Fold>
      )}
      {full && workflow.audit.length > 0 && <Fold label={t("subagent.wfAudit")}>{() => <AuditList audit={workflow.audit} />}</Fold>}
      {full && workflow.log.length > 0 && <Fold label={t("subagent.wfLog")}>{() => <Code text={workflow.log.join("\n")} />}</Fold>}
      {workflow.error && <p className="m-0 border-t px-2.5 py-2 wrap-anywhere whitespace-pre-wrap text-error">{workflow.error}</p>}
      {full && workflow.status === "done" && workflow.result != null && (
        <Fold label={t("subagent.wfResult")}>{() => <Code text={JSON.stringify(workflow.result, null, 2)} />}</Fold>
      )}
      {error && <p className="m-0 border-t px-2.5 py-2 wrap-anywhere text-error">{error}</p>}
    </div>
  );
}

const isCallOpen = (tool: ToolCall) => tool.status === "pending" || tool.status === "in_progress";

/** The id of a session's newest workflow that waits to be allowed */
export function newestPending(s: Pick<ReturnType<typeof useStore.getState>, "workflows" | "workflowsBySession">, sessionId: string): string | null {
  let newest: WorkflowRecord | null = null;
  for (const id of workflowIdsOf(s, sessionId)) {
    const w = s.workflows[id];
    if (w?.status === "pending" && (!newest || w.created_at > newest.created_at)) newest = w;
  }
  return newest?.id ?? null;
}

/** A run_workflow call in the transcript: the workflow's card once Plyfold has answered */
export function WorkflowCall({ tool, parentId }: { tool: ToolCall; parentId?: string }) {
  const t = useT();
  const answered = requestedWorkflow(tool.result);
  // The call waits for the person to allow the workflow, so until it answers, the workflow is this session's newest
  // one still waiting
  const waiting = useStore((s) => (answered || !parentId || !isCallOpen(tool) ? null : newestPending(s, parentId)));
  const id = answered ?? waiting;
  const workflow = useStore((s) => (id ? s.workflows[id] : undefined));
  useEffect(() => {
    if (id && !workflow && parentId) void useStore.getState().loadWorkflows(parentId);
  }, [id, workflow, parentId]);
  const failed = tool.status === "failed" || (!id && tool.status === "completed");
  if (!workflow || !parentId) {
    return (
      <div className="overflow-hidden rounded-[10px] border bg-card text-xs">
        <p className="m-0 flex items-center gap-2 px-2.5 py-2 text-muted-foreground">
          {!failed && <Spinner className="size-3.5 shrink-0 text-working" aria-hidden />}
          {failed ? t("subagent.wfFailedToRequest") : t("subagent.wfStarting")}
        </p>
        {failed && tool.result && <p className="m-0 border-t px-3 py-2 wrap-anywhere whitespace-pre-wrap text-error">{tool.result.slice(0, 500)}</p>}
      </div>
    );
  }
  return <WorkflowCard workflow={workflow} parentId={parentId} />;
}

/** The message a finished workflow hands back: `{ workflow, title, status, result, error, sessions }`, maybe cut short */
export function workflowOutcome(text: string): { id: string | null; status: WorkflowStatus | null; result: unknown; error: string | null } {
  try {
    const value = JSON.parse(text) as { workflow?: unknown; status?: unknown; result?: unknown; error?: unknown };
    const status = typeof value.status === "string" && value.status in STATUS_KEY ? (value.status as WorkflowStatus) : null;
    return {
      id: typeof value.workflow === "string" ? value.workflow : null,
      status,
      result: value.result ?? null,
      error: typeof value.error === "string" ? value.error : null,
    };
  } catch {
    return { id: null, status: null, result: null, error: null };
  }
}

/**
 * A message from a workflow (rather than a session): a workflow hands its outcome back this way, from the workflow's id
 * ("w…"; sessions are "s…"), so a session titled like one is not taken for it. Messages stored before the rename carry
 * the old "Superweave: " prefix.
 */
const WORKFLOW_SENDER = /^(?:Workflow|Superweave): /;
export const isWorkflowSender = (peer: { id: string; title: string }) => /^w[A-Za-z0-9_-]+$/.test(peer.id) && WORKFLOW_SENDER.test(peer.title);

/** A finished workflow's outcome in the transcript: what it returned, folded, and a way to its side panel */
export function WorkflowDone({ sessionId, peer, text, at }: { sessionId?: string; peer: { id: string; title: string }; text: string; at: number | null }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const outcome = workflowOutcome(text);
  const id = outcome.id ?? peer.id;
  const workflow = useStore((s) => s.workflows[id]);
  useEffect(() => {
    if (!workflow && sessionId) void useStore.getState().loadWorkflows(sessionId);
  }, [workflow, sessionId]);
  const status = workflow?.status ?? outcome.status ?? "done";
  const title = workflow?.title ?? peer.title.replace(WORKFLOW_SENDER, "");
  const starts = (workflow?.agents ?? []).map((a) => a.started_at).filter((v): v is number => v !== null);
  const took = workflow?.finished_at && starts.length ? workflow.finished_at - Math.min(...starts) : null;
  const result = outcome.result ?? workflow?.result ?? null;
  const error = outcome.error ?? workflow?.error ?? null;
  return (
    <div data-session-event="workflow" className="w-full min-w-0 overflow-hidden rounded-[10px] border bg-card text-xs">
      <div className="flex min-w-0 items-center gap-x-2 px-2.5 py-2 hover:bg-accent/50">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 grow items-center gap-x-2 text-left text-muted-foreground"
        >
          <ChevronRight className={cn("size-3.5 shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")} aria-hidden />
          <Network className="size-3.5 shrink-0" aria-hidden />
          <span className="shrink-0">{t("subagent.wfFinished")}</span>
          <span className="min-w-0 truncate text-foreground">{title}</span>
        </button>
        {workflow && workflow.agents.length > 0 && (
          <span className="shrink-0 font-mono text-muted-foreground tabular">
            {t("subagent.wfAgentsDone", { done: workflow.agents.filter(agentDone).length, count: workflow.agents.length })}
          </span>
        )}
        {took !== null && <span className="shrink-0 font-mono text-muted-foreground tabular">{seconds(took)}</span>}
        <StatusMark status={status} />
        {at != null && (
          <time dateTime={new Date(at).toISOString()} className="shrink-0 font-mono text-muted-foreground tabular">
            {new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          </time>
        )}
      </div>
      {open && (
        <div className="flex flex-col gap-2 border-t px-2.5 py-2">
          {error && <p className="m-0 wrap-anywhere whitespace-pre-wrap text-error">{error}</p>}
          {result != null && <Code text={typeof result === "string" ? result : JSON.stringify(result, null, 2)} />}
          {result == null && !error && <Code text={text} />}
          {sessionId && (
            <button
              type="button"
              onClick={() => openWorkflowPanel(sessionId, id)}
              className="flex h-6 w-fit items-center gap-1 rounded-md px-2 text-xs text-foreground hover:bg-accent"
            >
              <PanelRight className="size-3.5" aria-hidden />
              {t("subagent.wfShowDetails")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
