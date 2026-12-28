// An Ultra Workflow as a tab of its own. The plan is the screen: a map of its tasks in the order they can run, the
// orchestrator above it, and whatever is selected (the orchestrator, a task, an earlier session, or the overview)
// beside it with its conversation. Allowing the request, answering its question and reading its result happen here too
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, GitBranch, RotateCcw, ScrollText, Square, Workflow } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { UltraTask, WorkflowAccess, WorkflowRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ultraTargetOf } from "@/state/paneIds";
import { isBusyStatus, useStore } from "@/state/store";
import { NODE_HEIGHT, NODE_WIDTH, ultraMap } from "@/state/ultraMap";
import { Spinner, StatusIcon, statusLabelKey } from "../icons";
import { Keys } from "../Keys";
import { ColumnResizer, NARROW_PX, useWidth } from "./columnLayout";
import { DelegatedSessionView } from "./DelegatedSession";
import { Markdown } from "./Markdown";
import { useSideColumnWidth } from "./sideColumn";
import { AgentRow, useActivity } from "./WorkflowCard";
import { AuditList, GovernanceLimits, StateList } from "./WorkflowGovernance";
import { OrchestratorProfile, ProfileChip, TaskDetails, taskHint, taskProfile } from "./WorkflowPlan";
import { AccessPicker, Code, CommandList, Elapsed, Fold, QuestionCard, STATE_LABEL, StatusMark, TaskMark, isFinished, taskState } from "./workflowParts";

/** What is beside the map: the overview, the orchestrator, a task ("task:<id>") or one session ("session:<id>") */
type Selection = "overview" | "orchestrator" | `task:${string}` | `session:${string}`;

/** A session's state when it needs a look: working ones already show a spinner */
function useNeedsPerson(session: string | null): boolean {
  return useStore((s) => {
    if (!session) return false;
    const pending = s.pending[session];
    return s.records[session]?.status === "awaiting_permission" || !!pending?.permissions.length || !!pending?.forms.length;
  });
}

const NODE = "flex flex-col rounded-[10px] border bg-card text-left text-xs hover:bg-accent";
const CHOSEN = "border-foreground/50 bg-accent";

function TaskNode({ task, workflow, selected, onSelect }: { task: UltraTask; workflow: WorkflowRecord; selected: boolean; onSelect: () => void }) {
  const t = useT();
  const running = workflow.status === "running";
  const tasks = workflow.ultra?.tasks ?? [];
  const state = taskState(task, tasks, running);
  const asks = useNeedsPerson(state === "working" ? task.session : null);
  const agent = task.session ? workflow.agents.find((a) => a.session === task.session) : undefined;
  const label = asks ? t(statusLabelKey("awaiting_permission")) : t(STATE_LABEL[state]);
  const profile = taskProfile(task, workflow);
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      title={taskHint(task, label, (ids) => t("subagent.wfTaskAfter", { ids }))}
      style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}
      className={cn(NODE, "justify-between px-2.5 py-2", selected && CHOSEN)}
    >
      <span className="flex min-w-0 items-start gap-2">
        <span className="mt-px flex shrink-0">{asks ? <StatusIcon status="awaiting_permission" className="size-3.5" /> : <TaskMark state={state} />}</span>
        <span className={cn("line-clamp-2 min-w-0 wrap-anywhere", isFinished(state) || state === "blocked" ? "text-muted-foreground" : "text-foreground")}>
          {task.title}
        </span>
      </span>
      <span className="flex items-center gap-2 pl-5.5 text-muted-foreground">
        {profile && <ProfileChip profile={profile} bare />}
        {task.runs > 1 && (
          <span className="flex items-center gap-0.5 font-mono tabular" title={t("subagent.wfTaskRuns", { count: task.runs })}>
            <RotateCcw className="size-3" aria-hidden />
            {task.runs}
          </span>
        )}
        {agent?.started_at != null && (
          <Elapsed
            start={agent.started_at}
            end={agent.finished_at ?? (running ? null : (workflow.finished_at ?? agent.started_at))}
            className="ml-auto font-mono tabular"
          />
        )}
      </span>
    </button>
  );
}

function OrchestratorNode({ workflow, selected, onSelect }: { workflow: WorkflowRecord; selected: boolean; onSelect: () => void }) {
  const t = useT();
  const ultra = workflow.ultra!;
  const running = workflow.status === "running";
  const status = useStore((s) => (ultra.orchestrator ? s.records[ultra.orchestrator]?.status : undefined));
  const asks = useNeedsPerson(running ? ultra.orchestrator : null);
  const followUps = ultra.restarts + ultra.wakes + ultra.nudges;
  return (
    <button type="button" aria-pressed={selected} onClick={onSelect} className={cn(NODE, "h-9 w-full flex-row items-center gap-2 px-2.5", selected && CHOSEN)}>
      {running && (asks || (status && isBusyStatus(status))) ? (
        <StatusIcon status={asks ? "awaiting_permission" : status!} className="size-3.5 shrink-0" />
      ) : (
        <Workflow className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <span className="min-w-0 grow truncate font-medium text-foreground">{t("subagent.wfOrchestratorRow")}</span>
      {followUps > 0 && (
        <span
          className="flex shrink-0 items-center gap-0.5 font-mono text-muted-foreground tabular"
          title={t("subagent.wfOrchestratorFollowUps", { restarts: ultra.restarts, wakes: ultra.wakes, nudges: ultra.nudges })}
        >
          <RotateCcw className="size-3" aria-hidden />
          {followUps}
        </span>
      )}
      <ProfileChip profile={ultra.orchestrator_profile} bare />
    </button>
  );
}

function PlanMap({ workflow, selected, onSelect }: { workflow: WorkflowRecord; selected: Selection | null; onSelect: (s: Selection) => void }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const tasks = workflow.ultra!.tasks;
  const map = useMemo(() => ultraMap(tasks, width), [tasks, width]);
  const done = useMemo(() => new Set(tasks.filter((x) => x.status === "done").map((x) => x.id)), [tasks]);
  const chosen = selected?.startsWith("task:") ? selected.slice("task:".length) : null;
  return (
    <div className="min-h-0 grow overflow-auto p-4">
      <div ref={box} className="flex flex-col gap-4">
        <OrchestratorNode workflow={workflow} selected={selected === "orchestrator"} onSelect={() => onSelect("orchestrator")} />
        {tasks.length === 0 && workflow.status === "running" && <p className="m-0 text-xs text-muted-foreground">{t("subagent.wfPlanEmpty")}</p>}
        <div className="relative" style={{ width: map.width, height: map.height }}>
          <svg width={map.width} height={map.height} className="absolute inset-0" aria-hidden>
            {map.edges.map((e) => {
              const lit = chosen !== null && (e.from === chosen || e.to === chosen);
              return (
                <path
                  key={`${e.from}>${e.to}`}
                  d={e.path}
                  fill="none"
                  strokeWidth={1.5}
                  // Dashed until the task it comes from is done
                  strokeDasharray={done.has(e.from) ? undefined : "4 4"}
                  className={lit ? "stroke-foreground/70" : "stroke-foreground/20"}
                />
              );
            })}
          </svg>
          <ol aria-label={t("subagent.ultraPlan")} className="m-0 list-none p-0">
            {map.nodes.map(({ task, x, y }) => (
              <li key={task.id} className="absolute" style={{ left: x, top: y }}>
                <TaskNode task={task} workflow={workflow} selected={chosen === task.id} onSelect={() => onSelect(`task:${task.id}`)} />
              </li>
            ))}
          </ol>
        </div>
      </div>
    </div>
  );
}

/** The top of what is selected; the back button only where it covers the map */
function DetailHeader({
  mark,
  title,
  note,
  onBack,
  children,
}: {
  mark?: React.ReactNode;
  title: string;
  note?: string;
  onBack?: () => void;
  children?: React.ReactNode;
}) {
  const t = useT();
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b px-3 text-xs">
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          aria-label={t("subagent.ultraBack")}
          title={t("subagent.ultraBack")}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft className="size-3.5" aria-hidden />
        </button>
      )}
      {mark}
      <span className="min-w-0 truncate font-medium text-foreground" title={title}>
        {title}
      </span>
      {note && <span className="shrink-0 text-muted-foreground">{note}</span>}
      <span className="grow" />
      {children}
    </div>
  );
}

/** Stops one session (a task's, or the orchestrator's turn) while it works */
function StopSession({ id, title }: { id: string; title: string }) {
  const t = useT();
  const busy = useStore((s) => !!s.records[id] && isBusyStatus(s.records[id].status));
  if (!busy) return null;
  const label = t("subagent.stopLabel", { title });
  return (
    <button
      type="button"
      onClick={() => void useStore.getState().cancel(id)}
      aria-label={label}
      title={label}
      className="flex size-6 shrink-0 items-center justify-center rounded-md text-error hover:bg-accent"
    >
      <Square className="size-2.5 fill-current" aria-hidden />
    </button>
  );
}

function TaskDetail({ workflow, task, onBack }: { workflow: WorkflowRecord; task: UltraTask; onBack?: () => void }) {
  const t = useT();
  const running = workflow.status === "running";
  const tasks = workflow.ultra!.tasks;
  const state = taskState(task, tasks, running);
  const details = <TaskDetails task={task} tasks={tasks} running={running} state={state} />;
  return (
    <>
      <DetailHeader mark={<TaskMark state={state} />} title={task.title} note={t(STATE_LABEL[state])} onBack={onBack}>
        {task.session && running && <StopSession id={task.session} title={task.title} />}
      </DetailHeader>
      {task.session ? (
        <>
          <div className="max-h-[45%] shrink-0 overflow-y-auto border-b text-xs [&>div]:border-t-0">
            <Fold label={t("subagent.ultraTaskDetails")} defaultOpen={state === "failed"}>
              {() => details}
            </Fold>
          </div>
          <DelegatedSessionView key={task.session} mainId={workflow.session_id} sessionId={task.session} headless />
        </>
      ) : (
        <div className="min-h-0 grow overflow-y-auto px-3 py-3 text-xs">{details}</div>
      )}
    </>
  );
}

/** What finish handed back: `{ summary, result, branches }` */
function outcomeOf(result: unknown): { summary: string; branches: string[]; rest: unknown } {
  const r = (result && typeof result === "object" ? result : {}) as { summary?: unknown; branches?: unknown; result?: unknown };
  return {
    summary: typeof r.summary === "string" ? r.summary : "",
    branches: Array.isArray(r.branches) ? r.branches.filter((b): b is string => typeof b === "string") : [],
    rest: r.result ?? null,
  };
}

/** A branch the work ended on; it opens the Git tab of the session whose branch it is */
function BranchRow({ workflow, branch }: { workflow: WorkflowRecord; branch: string }) {
  const t = useT();
  const session = useStore((s) => workflow.agents.find((a) => s.records[a.session]?.branch === branch)?.session ?? null);
  return (
    <button
      type="button"
      disabled={!session}
      onClick={() => session && useStore.getState().openDiff(session, "git")}
      title={session ? t("subagent.ultraOpenBranch", { branch }) : branch}
      className="flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left hover:bg-accent disabled:hover:bg-transparent"
    >
      <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 truncate font-mono text-foreground">{branch}</span>
    </button>
  );
}

function Overview({ workflow, onOpen, onBack }: { workflow: WorkflowRecord; onOpen: (session: string) => void; onBack?: () => void }) {
  const t = useT();
  const running = workflow.status === "running";
  const activity = useActivity(workflow.id, running, workflow.agents.length > 0);
  const { summary, branches, rest } = outcomeOf(workflow.result);
  const state = workflow.state ?? {};
  return (
    <>
      <DetailHeader title={t("subagent.ultraOverview")} onBack={onBack} />
      <div className="min-h-0 grow overflow-y-auto text-xs">
        {(summary || workflow.error || branches.length > 0) && (
          <div className="flex flex-col gap-3 border-b px-3 py-3">
            {workflow.error && <p className="m-0 wrap-anywhere whitespace-pre-wrap text-error">{workflow.error}</p>}
            {summary && (
              <div className="text-[13px]">
                <Markdown text={summary} />
              </div>
            )}
            {branches.length > 0 && (
              <div className="flex flex-col gap-0.5">
                <span className="text-muted-foreground">{t("subagent.ultraBranches")}</span>
                {branches.map((b) => (
                  <BranchRow key={b} workflow={workflow} branch={b} />
                ))}
              </div>
            )}
          </div>
        )}
        <div className="flex flex-col gap-3 px-3 py-3">
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground">{t("subagent.wfGoal")}</span>
            <p className="m-0 text-[13px] whitespace-pre-wrap wrap-anywhere text-foreground">{workflow.ultra!.goal}</p>
          </div>
          <GovernanceLimits workflow={workflow} withAccess />
          <CommandList workflow={workflow} />
        </div>
        {workflow.agents.length > 0 && (
          <Fold label={t("subagent.wfSessions", { count: workflow.agents.length })}>
            {() => (
              <ul className="m-0 flex list-none flex-col p-0">
                {workflow.agents.map((agent) => (
                  <AgentRow key={agent.session} agent={agent} onOpen={onOpen} activity={activity[agent.session]} />
                ))}
              </ul>
            )}
          </Fold>
        )}
        {rest != null && <Fold label={t("subagent.wfResult")}>{() => <Code text={typeof rest === "string" ? rest : JSON.stringify(rest, null, 2)} />}</Fold>}
        {Object.keys(state).length > 0 && <Fold label={t("subagent.wfState")}>{() => <StateList state={state} />}</Fold>}
        {workflow.audit.length > 0 && <Fold label={t("subagent.wfAudit")}>{() => <AuditList audit={workflow.audit} />}</Fold>}
      </div>
    </>
  );
}

/** Before it runs: what is asked for, in full, and the choice */
function Request({ workflow }: { workflow: WorkflowRecord }) {
  const t = useT();
  const ultra = workflow.ultra!;
  const [access, setAccess] = useState<WorkflowAccess>(workflow.governance.access);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const focusAllow = useCallback((button: HTMLButtonElement | null) => button?.focus({ preventScroll: true }), []);
  const act = (call: Promise<void>) => {
    setBusy(true);
    setError(null);
    call.catch((e: unknown) => setError(String(e))).finally(() => setBusy(false));
  };
  return (
    <div className="min-h-0 grow overflow-y-auto px-4 py-6">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-5 text-xs" role="group" aria-label={t("subagent.wfRequested")}>
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground">{t("subagent.wfGoal")}</span>
          <p className="m-0 text-sm whitespace-pre-wrap wrap-anywhere text-foreground">{ultra.goal}</p>
        </div>
        <p className="m-0 text-muted-foreground">{t("subagent.wfUltraAsk")}</p>
        <div className="flex flex-col gap-1.5">
          <span className="text-muted-foreground">
            <OrchestratorProfile ultra={ultra} />
          </span>
          <span className="font-mono text-muted-foreground tabular">{t("subagent.wfConcurrency", { count: workflow.concurrency })}</span>
          <GovernanceLimits workflow={workflow} />
        </div>
        <CommandList workflow={workflow} wrap />
        <AccessPicker value={access} onChange={setAccess} />
        {error && <p className="m-0 wrap-anywhere text-error">{error}</p>}
        <div className="flex items-center gap-1.5">
          <Button size="sm" ref={focusAllow} disabled={busy} onClick={() => act(api.approveWorkflow(workflow.id, access))} className="h-7 gap-1.5 px-2.5">
            {t("subagent.wfAllow")}
            <Keys keys={["enter"]} onPrimary />
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act(api.denyWorkflow(workflow.id))} className="h-7 px-2.5">
            {t("subagent.wfDeny")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function Header({ workflow, overview, onOverview }: { workflow: WorkflowRecord; overview: boolean; onOverview?: () => void }) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  const tasks = workflow.ultra!.tasks;
  const running = workflow.status === "running";
  const finished = tasks.filter((x) => x.status === "done" || x.status === "skipped").length;
  const starts = workflow.agents.flatMap((a) => (a.started_at === null ? [] : [a.started_at]));
  const since = starts.length ? Math.min(...starts) : null;
  return (
    <>
      <div className="flex h-11 shrink-0 items-center gap-3 border-b px-4 text-xs">
        <Workflow className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <h2 className="m-0 min-w-0 grow truncate text-sm font-medium text-foreground" title={workflow.title}>
          {workflow.title}
        </h2>
        {tasks.length > 0 && (
          <span className="shrink-0 font-mono text-muted-foreground tabular" title={t("subagent.wfAgentsDone", { done: finished, count: tasks.length })}>
            {finished}/{tasks.length}
          </span>
        )}
        {since !== null && (
          <Elapsed
            start={since}
            end={running ? null : (workflow.finished_at ?? since)}
            className="hidden shrink-0 font-mono text-muted-foreground tabular @md:inline"
          />
        )}
        <StatusMark status={workflow.status} />
        {onOverview && (
          <button
            type="button"
            aria-pressed={overview}
            aria-label={t("subagent.ultraOverview")}
            title={t("subagent.ultraOverview")}
            onClick={onOverview}
            className={cn(
              "flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-foreground",
              overview ? "bg-accent text-foreground" : "text-muted-foreground",
            )}
          >
            <ScrollText className="size-3.5" aria-hidden />
          </button>
        )}
        {running && (
          <button
            type="button"
            onClick={() =>
              void api.stopWorkflow(workflow.id).then(
                () => setError(null),
                (e: unknown) => setError(String(e)),
              )
            }
            className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-error hover:bg-accent"
          >
            <Square className="size-2.5 fill-current" aria-hidden />
            {t("subagent.wfStop")}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="m-0 border-b px-4 py-2 text-xs wrap-anywhere text-error">
          {error}
        </p>
      )}
    </>
  );
}

function Detail({
  workflow,
  selected,
  onSelect,
  onBack,
}: {
  workflow: WorkflowRecord;
  selected: Selection;
  onSelect: (s: Selection) => void;
  onBack?: () => void;
}) {
  const t = useT();
  const ultra = workflow.ultra!;
  const task = selected.startsWith("task:") ? ultra.tasks.find((x) => `task:${x.id}` === selected) : undefined;
  const session = selected.startsWith("session:") ? selected.slice("session:".length) : null;
  const sessionTitle = useStore((s) => (session ? s.records[session]?.title : undefined));
  if (task) return <TaskDetail key={task.id} workflow={workflow} task={task} onBack={onBack} />;
  if (session) {
    return (
      <>
        <DetailHeader title={sessionTitle ?? ""} onBack={onBack ?? (() => onSelect("overview"))}>
          <StopSession id={session} title={sessionTitle ?? ""} />
        </DetailHeader>
        <DelegatedSessionView key={session} mainId={workflow.session_id} sessionId={session} headless />
      </>
    );
  }
  if (selected === "orchestrator") {
    return (
      <>
        <DetailHeader
          mark={<Workflow className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
          title={t("subagent.wfOrchestratorRow")}
          onBack={onBack}
        >
          {ultra.orchestrator && <StopSession id={ultra.orchestrator} title={t("subagent.wfOrchestratorRow")} />}
        </DetailHeader>
        {ultra.orchestrator ? (
          <DelegatedSessionView key={ultra.orchestrator} mainId={workflow.session_id} sessionId={ultra.orchestrator} headless />
        ) : (
          <p className="m-0 flex items-center gap-2 p-3 text-xs text-muted-foreground">
            {workflow.status === "running" && <Spinner className="size-3.5 shrink-0 text-working" aria-hidden />}
            {t(workflow.status === "running" ? "subagent.wfStarting" : "subagent.missing")}
          </p>
        )}
      </>
    );
  }
  return <Overview workflow={workflow} onOpen={(id) => onSelect(`session:${id}`)} onBack={onBack} />;
}

export function UltraPane({ index, id }: { index: number; id: string }) {
  const t = useT();
  const target = ultraTargetOf(id);
  const sessionId = target?.sessionId ?? "";
  const workflow = useStore((s) => (target ? s.workflows[target.workflowId] : undefined));
  const asked = useStore((s) => !!s.sessions[sessionId]);
  const [read, setRead] = useState(false);
  // Read when the tab is shown first, and again if the record was dropped to save memory
  const missing = !workflow;
  useEffect(() => {
    if (missing && asked)
      void useStore
        .getState()
        .loadWorkflows(sessionId)
        .finally(() => setRead(true));
  }, [missing, asked, sessionId]);

  const pane = useRef<HTMLElement>(null);
  const width = useWidth(pane);
  const narrow = width < NARROW_PX;
  const [column, setColumn, resetColumn] = useSideColumnWidth(pane, "plyfold.ultraColumnWidth");
  const [picked, setPicked] = useState<Selection | null>(null);

  let body: React.ReactNode;
  if (!workflow?.ultra) {
    body = (
      <p className="m-0 flex items-center gap-2 p-4 text-xs text-muted-foreground">
        {asked && !read ? <Spinner className="size-3.5 text-working" aria-label={t("subagent.wfStarting")} /> : t("subagent.ultraMissing")}
      </p>
    );
  } else if (workflow.status === "pending") {
    body = (
      <>
        <Header workflow={workflow} overview={false} />
        <Request key={workflow.id} workflow={workflow} />
      </>
    );
  } else {
    // Nothing picked: beside the map, the orchestrator while it runs, then what came of it. A task that left the plan
    // falls back to that too
    const gone = picked?.startsWith("task:") && !workflow.ultra.tasks.some((x) => `task:${x.id}` === picked);
    const chosen = gone ? null : picked;
    const beside: Selection = chosen ?? (workflow.status === "running" ? "orchestrator" : "overview");
    const covers = narrow && chosen !== null;
    body = (
      <>
        <Header
          workflow={workflow}
          overview={narrow ? chosen === "overview" : beside === "overview"}
          onOverview={() => setPicked(narrow && chosen === "overview" ? null : "overview")}
        />
        {workflow.status === "running" && workflow.question && (
          <div className="shrink-0 border-b px-4 py-3">
            <QuestionCard
              key={workflow.question.question}
              title={workflow.title}
              question={workflow.question}
              className="mx-auto w-full max-w-2xl"
              onAnswer={(answer) => api.answerWorkflow(workflow.id, answer)}
              onStop={() => api.stopWorkflow(workflow.id)}
            />
          </div>
        )}
        <div className="flex min-h-0 grow">
          {!covers && (
            <div className="flex min-w-0 grow flex-col">
              <PlanMap workflow={workflow} selected={narrow ? chosen : beside} onSelect={setPicked} />
            </div>
          )}
          {covers && (
            <div data-drop-scope className="flex min-w-0 grow flex-col">
              <Detail workflow={workflow} selected={beside} onSelect={setPicked} onBack={() => setPicked(null)} />
            </div>
          )}
          {!narrow && (
            <div data-drop-scope className="relative flex shrink-0 flex-col border-l" style={{ width: column }}>
              <ColumnResizer width={column} onChange={setColumn} onReset={resetColumn} edge="left" />
              <Detail workflow={workflow} selected={beside} onSelect={setPicked} />
            </div>
          )}
        </div>
      </>
    );
  }
  return (
    <section
      ref={pane}
      aria-label={workflow?.title ?? t("subagent.ultraTitle")}
      onMouseDown={() => useStore.getState().focusPane(index)}
      className="@container flex min-h-0 min-w-0 flex-col"
    >
      {body}
    </section>
  );
}
