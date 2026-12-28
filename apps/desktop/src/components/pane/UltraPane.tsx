// An Ultra Workflow as a tab of its own. The main column is what the person follows: a question or the request to allow,
// the goal, what came of it, and the plan as a map of its tasks in the order they can run. Beside it, and closable, are
// the limits, usage and records, or the conversation of the task or orchestrator that is selected
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowUp, GitBranch, Play, RotateCcw, Square, Workflow } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { UltraFollowUp, UltraTask, WorkflowAccess, WorkflowRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ultraTargetOf } from "@/state/paneIds";
import { readComposerDraft, saveComposerDraft } from "@/state/composerDrafts";
import { isSendKey } from "@/lib/keys";
import { useHeldSelector } from "@/lib/visibility";
import { isBusyStatus, useStore } from "@/state/store";
import { NODE_HEIGHT, NODE_WIDTH, ultraMap } from "@/state/ultraMap";
import { Spinner, StatusIcon, statusLabelKey } from "../icons";
import { Keys } from "../Keys";
import { useAutoGrow } from "./autoGrow";
import { useWidth } from "./columnLayout";
import { DelegatedSessionView } from "./DelegatedSession";
import { Markdown } from "./Markdown";
import { AddMenu, AttachedChips } from "./Attachments";
import { MentionMenu } from "./Mention";
import { useFileInput } from "./useFileInput";
import { Asked, RequestBody, RequestSide, ULTRA_COLUMN, UltraFacts, UltraFrame, useUltraLayout } from "./UltraFrame";
import { AgentRow, useActivity } from "./WorkflowCard";
import { AuditList, StateList } from "./WorkflowGovernance";
import { ProfileChip, TaskDetails, taskHint, taskProfile } from "./WorkflowPlan";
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

const TaskNode = memo(function TaskNode({
  task,
  workflow,
  selected,
  onSelect,
}: {
  task: UltraTask;
  workflow: WorkflowRecord;
  selected: boolean;
  onSelect: () => void;
}) {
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
});

const OrchestratorNode = memo(function OrchestratorNode({
  workflow,
  selected,
  onSelect,
}: {
  workflow: WorkflowRecord;
  selected: boolean;
  onSelect: () => void;
}) {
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
});

function PlanMap({ workflow, selected, onSelect }: { workflow: WorkflowRecord; selected: Selection | null; onSelect: (s: Selection) => void }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const flooredWidth = Math.floor(width);
  const tasks = workflow.ultra!.tasks;
  // Recompute map geometry only when task topology or available pixel width changes, not on status/token/audit ticks
  const topologyKey = tasks.map((x) => `${x.id}:${x.depends_on.join(",")}`).join("|");
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const map = useMemo(() => ultraMap(tasksRef.current, flooredWidth), [topologyKey, flooredWidth]); // eslint-disable-line react-hooks/exhaustive-deps
  const taskById = useMemo(() => new Map(tasks.map((x) => [x.id, x])), [tasks]);
  const done = useMemo(() => new Set(tasks.filter((x) => x.status === "done").map((x) => x.id)), [tasks]);
  const chosen = selected?.startsWith("task:") ? selected.slice("task:".length) : null;
  const selectOrchestrator = useCallback(() => onSelect("orchestrator"), [onSelect]);
  return (
    <div>
      <div ref={box} className="flex flex-col gap-4">
        <OrchestratorNode workflow={workflow} selected={selected === "orchestrator"} onSelect={selectOrchestrator} />
        {tasks.length === 0 && workflow.status === "running" && <p className="m-0 text-xs text-muted-foreground">{t("subagent.wfPlanEmpty")}</p>}
        <div className="relative" style={{ width: map.width, height: map.height }}>
          <svg width={map.width} height={map.height} className="absolute inset-0 overflow-visible" aria-hidden>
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
            {map.nodes.map(({ task, x, y }) => {
              const latest = taskById.get(task.id) ?? task;
              return (
                <li key={task.id} className="absolute" style={{ left: x, top: y }}>
                  <TaskNode task={latest} workflow={workflow} selected={chosen === task.id} onSelect={() => onSelect(`task:${task.id}`)} />
                </li>
              );
            })}
          </ol>
        </div>
      </div>
    </div>
  );
}

/** The top of the side column; the back button leads to the overview, or to the plan where the column covers it */
function DetailHeader({
  mark,
  title,
  note,
  onBack,
  backLabel,
  children,
}: {
  mark?: React.ReactNode;
  title: string;
  note?: string;
  onBack?: () => void;
  backLabel?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b px-3 text-xs">
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          aria-label={backLabel}
          title={backLabel}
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

function TaskDetail({ workflow, task, onBack, backLabel }: { workflow: WorkflowRecord; task: UltraTask; onBack: () => void; backLabel: string }) {
  const t = useT();
  const running = workflow.status === "running";
  const tasks = workflow.ultra!.tasks;
  const state = taskState(task, tasks, running);
  const details = <TaskDetails task={task} tasks={tasks} running={running} state={state} />;
  return (
    <>
      <DetailHeader mark={<TaskMark state={state} />} title={task.title} note={t(STATE_LABEL[state])} onBack={onBack} backLabel={backLabel}>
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

/** What came of it, once it ended: why it failed, what finish said, and the branches the work is on */
function Outcome({ workflow }: { workflow: WorkflowRecord }) {
  const t = useT();
  const { summary, branches } = outcomeOf(workflow.result);
  if (!summary && !workflow.error && branches.length === 0) return null;
  return (
    <section aria-label={t("subagent.wfResult")} className="flex flex-col gap-3 text-xs">
      <span className="-mb-2 text-muted-foreground">{t("subagent.wfResult")}</span>
      {workflow.error && <p className="m-0 text-[13px] wrap-anywhere whitespace-pre-wrap text-error">{workflow.error}</p>}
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
    </section>
  );
}

function Overview({ workflow, onOpen, onBack }: { workflow: WorkflowRecord; onOpen: (session: string) => void; onBack?: () => void }) {
  const t = useT();
  const activity = useActivity(workflow.id, workflow.status === "running", workflow.agents.length > 0);
  const { rest } = outcomeOf(workflow.result);
  const state = workflow.state ?? {};
  const followUps = workflow.ultra!.follow_ups ?? [];
  return (
    <>
      <DetailHeader title={t("subagent.ultraOverview")} onBack={onBack} backLabel={t("subagent.ultraBack")} />
      <div className="min-h-0 grow overflow-y-auto text-xs">
        <div className="flex flex-col gap-4 px-3 py-3">
          <UltraFacts workflow={workflow} />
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
        {followUps.length > 0 && <Fold label={t("subagent.ultraEarlier")}>{() => <EarlierResults followUps={followUps} />}</Fold>}
        {rest != null && (
          <Fold label={t("subagent.ultraResultData")}>{() => <Code text={typeof rest === "string" ? rest : JSON.stringify(rest, null, 2)} />}</Fold>
        )}
        {Object.keys(state).length > 0 && <Fold label={t("subagent.wfState")}>{() => <StateList state={state} />}</Fold>}
        {workflow.audit.length > 0 && <Fold label={t("subagent.wfAudit")}>{() => <AuditList audit={workflow.audit} />}</Fold>}
      </div>
    </>
  );
}

/** Once it ended: more to do, or (after a failure or a stop) just going on from where it was */
function CarryOn({ paneId, workflow }: { paneId: string; workflow: WorkflowRecord }) {
  const sendKey = useStore((s) => s.settings.send_key ?? "enter");
  const t = useT();
  const [saved] = useState(() => readComposerDraft(paneId));
  const [text, setText] = useState(saved?.text ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useAutoGrow(text, 160);
  // @ looks where the session that asked works
  const root = useStore((s) => s.records[workflow.session_id]?.worktree_path ?? s.records[workflow.session_id]?.repo_path ?? null);
  const { att, mention } = useFileInput({ scope: paneId, root, text, setText, textRef: box, initialItems: saved?.attachments });
  useEffect(() => saveComposerDraft(paneId, { text, recipients: [], attachments: att.items }), [paneId, text, att.items]);
  const empty = !text.trim() && att.items.length === 0;
  const resumes = workflow.status !== "done" && empty;
  const ready = !busy && (resumes || !empty);
  const send = () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    api
      .continueUltraWorkflow(
        workflow.id,
        text,
        att.items.map((a) => a.wire),
      )
      // The box goes away as the workflow runs again; what was sent is not offered again when it is back
      .then(() => {
        saveComposerDraft(paneId, { text: "", recipients: [], attachments: [] });
        setText("");
        att.clear();
      })
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };
  const label = t(resumes ? "subagent.ultraResume" : "subagent.ultraContinue");
  return (
    <div className={cn(ULTRA_COLUMN, "shrink-0 pt-2 pb-4")}>
      {error && (
        <p role="alert" className="m-0 mb-2 text-xs wrap-anywhere text-error">
          {error}
        </p>
      )}
      <MentionMenu m={mention} boxRef={att.boxRef} />
      <div
        ref={att.boxRef}
        onPaste={att.onPaste}
        className={cn("flex flex-col gap-2 rounded-xl border border-input bg-card p-2 focus-within:border-ring", att.over && "border-ring bg-accent")}
      >
        <AttachedChips att={att} className="px-1.5 pt-1.5" />
        <div className="flex items-end gap-1">
          <AddMenu att={att} />
          <textarea
            ref={box}
            rows={1}
            value={text}
            aria-label={t("subagent.ultraFollowUp")}
            placeholder={t(workflow.status === "done" ? "subagent.ultraContinuePlaceholder" : "subagent.ultraResumePlaceholder")}
            onChange={(e) => {
              setText(e.target.value);
              mention.syncCaret();
            }}
            onSelect={mention.syncCaret}
            onKeyDown={(e) => {
              if (mention.onKeyDown(e) || !isSendKey(e, sendKey)) return;
              e.preventDefault();
              send();
            }}
            className="max-h-40 min-w-0 grow resize-none bg-transparent px-1.5 py-1 text-[13px] text-foreground outline-none placeholder:text-muted-foreground"
          />
          <Button size="sm" disabled={!ready} onClick={send} className="h-7 shrink-0 gap-1.5 px-2.5">
            {busy ? (
              <Spinner className="size-3.5" aria-hidden />
            ) : resumes ? (
              <Play className="size-3.5" aria-hidden />
            ) : (
              <ArrowUp className="size-3.5" aria-hidden />
            )}
            {label}
          </Button>
        </div>
      </div>
    </div>
  );
}

const askedIn = (f: UltraFollowUp) => f.prompt || (f.files ?? []).map((x) => x.name).join(", ");

/** What it had come to each time the person carried it on, latest first */
function EarlierResults({ followUps }: { followUps: readonly UltraFollowUp[] }) {
  const t = useT();
  return (
    <ol className="m-0 flex list-none flex-col gap-4 p-0">
      {followUps
        .map((f, i) => ({ f, asked: i > 0 ? askedIn(followUps[i - 1]) || t("subagent.ultraWentOn") : t("subagent.wfGoal") }))
        .reverse()
        .map(({ f, asked }) => (
          <li key={f.at} className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <span className="min-w-0 grow truncate text-foreground" title={asked}>
                {asked}
              </span>
              <StatusMark status={f.before} />
            </div>
            {f.error && <p className="m-0 wrap-anywhere whitespace-pre-wrap text-error">{f.error}</p>}
            {f.summary && <Markdown text={f.summary} />}
            {f.branches.map((b) => (
              <span key={b} className="truncate font-mono text-muted-foreground">
                {b}
              </span>
            ))}
          </li>
        ))}
    </ol>
  );
}

/** Before it runs: what is asked for, in full, and the choice */
function Request({ workflow, narrow }: { workflow: WorkflowRecord; narrow: boolean }) {
  const t = useT();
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
    <RequestBody workflow={workflow} narrow={narrow}>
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
    </RequestBody>
  );
}

/** The header's right end: how far it is, its state, and Stop */
function Status({ workflow, onError }: { workflow: WorkflowRecord; onError: (error: string | null) => void }) {
  const t = useT();
  const tasks = workflow.ultra!.tasks;
  const finished = tasks.filter((x) => x.status === "done" || x.status === "skipped").length;
  return (
    <>
      {tasks.length > 0 && (
        <span className="shrink-0 font-mono text-muted-foreground tabular" title={t("subagent.wfAgentsDone", { done: finished, count: tasks.length })}>
          {finished}/{tasks.length}
        </span>
      )}
      <StatusMark status={workflow.status} />
      {workflow.status === "running" && (
        <button
          type="button"
          onClick={() =>
            void api.stopWorkflow(workflow.id).then(
              () => onError(null),
              (e: unknown) => onError(String(e)),
            )
          }
          className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-error hover:bg-accent"
        >
          <Square className="size-2.5 fill-current" aria-hidden />
          {t("subagent.wfStop")}
        </button>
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
  /** Leaves the side column, where it covers the plan */
  onBack?: () => void;
}) {
  const t = useT();
  const toOverview = () => onSelect("overview");
  // Over the plan, a task or the orchestrator was opened from it: back goes there
  const back = onBack ?? toOverview;
  const backLabel = t(onBack ? "subagent.ultraBack" : "subagent.ultraToOverview");
  const ultra = workflow.ultra!;
  const task = selected.startsWith("task:") ? ultra.tasks.find((x) => `task:${x.id}` === selected) : undefined;
  const session = selected.startsWith("session:") ? selected.slice("session:".length) : null;
  const sessionTitle = useStore((s) => (session ? s.records[session]?.title : undefined));
  if (task) return <TaskDetail key={task.id} workflow={workflow} task={task} onBack={back} backLabel={backLabel} />;
  if (session) {
    return (
      <>
        <DetailHeader title={sessionTitle ?? ""} onBack={toOverview} backLabel={t("subagent.ultraToOverview")}>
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
          onBack={back}
          backLabel={backLabel}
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

const SIDE_KEY = "plyfold.ultraSide";

function readSideOpen(): boolean {
  try {
    return localStorage.getItem(SIDE_KEY) !== "closed";
  } catch {
    return true;
  }
}

function saveSideOpen(open: boolean) {
  try {
    localStorage.setItem(SIDE_KEY, open ? "open" : "closed");
  } catch {
    // Not remembered, still applied
  }
}

export function UltraPane({ index, id }: { index: number; id: string }) {
  const t = useT();
  const target = ultraTargetOf(id);
  const sessionId = target?.sessionId ?? "";
  // Held while the tab is hidden so background workflow progress saves do not redraw an off-screen pane
  const workflow = useStore(useHeldSelector((s) => (target ? s.workflows[target.workflowId] : undefined)));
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

  const layout = useUltraLayout();
  const { narrow } = layout;
  const [selected, setSelected] = useState<Selection>("overview");
  // Beside the plan the side column stays as it was left; over it, it opens only when asked for
  const [beside, setBeside] = useState(readSideOpen);
  const [over, setOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = narrow ? over : beside;
  const setOpen = (next: boolean) => {
    if (narrow) return setOver(next);
    setBeside(next);
    saveSideOpen(next);
  };

  if (!workflow?.ultra) {
    return (
      <UltraFrame index={index} layout={layout} title={t("subagent.ultraTitle")} side={null}>
        <p className="m-0 flex items-center gap-2 p-4 text-xs text-muted-foreground">
          {asked && !read ? <Spinner className="size-3.5 text-working" aria-label={t("subagent.wfStarting")} /> : t("subagent.ultraMissing")}
        </p>
      </UltraFrame>
    );
  }
  const status = <Status workflow={workflow} onError={setError} />;
  if (workflow.status === "pending") {
    // The limits are part of what is allowed: they cannot be closed here
    return (
      <UltraFrame index={index} layout={layout} title={workflow.title} status={status} side={narrow ? null : <RequestSide workflow={workflow} />}>
        <Request key={workflow.id} workflow={workflow} narrow={narrow} />
      </UltraFrame>
    );
  }
  // A task that left the plan falls back to the overview
  const gone = selected.startsWith("task:") && !workflow.ultra.tasks.some((x) => `task:${x.id}` === selected);
  const shown: Selection = gone ? "overview" : selected;
  const last = workflow.ultra.follow_ups?.at(-1);
  const ended = workflow.status === "done" || workflow.status === "failed" || workflow.status === "stopped";
  // Pressing what is selected puts the overview back
  const pick = (next: Selection) => {
    setSelected(open && next === shown ? "overview" : next);
    setOpen(true);
  };
  return (
    <UltraFrame
      index={index}
      layout={layout}
      title={workflow.title}
      status={status}
      side={open && <Detail workflow={workflow} selected={shown} onSelect={setSelected} onBack={narrow ? () => setOver(false) : undefined} />}
      onToggleSide={() => setOpen(!open)}
      // One that ended before it was allowed has no limits to go on under
      footer={ended && workflow.ultra.deadline_at !== null && <CarryOn key={workflow.id} paneId={id} workflow={workflow} />}
    >
      <div className={cn(ULTRA_COLUMN, "flex flex-col gap-6 py-4")}>
        {error && (
          <p role="alert" className="m-0 text-xs wrap-anywhere text-error">
            {error}
          </p>
        )}
        {workflow.status === "running" && workflow.question && (
          <QuestionCard
            key={workflow.question.question}
            title={workflow.title}
            question={workflow.question}
            className="w-full"
            onAnswer={(answer) => api.answerWorkflow(workflow.id, answer)}
            onStop={() => api.stopWorkflow(workflow.id)}
          />
        )}
        <Outcome workflow={workflow} />
        <Asked label={t("subagent.wfGoal")} text={workflow.ultra.goal} files={workflow.ultra.files} />
        {last && (
          <Asked
            key={last.at}
            label={t("subagent.ultraFollowUp")}
            text={last.prompt || (last.files?.length ? "" : t("subagent.ultraWentOn"))}
            files={last.files}
          />
        )}
        <PlanMap workflow={workflow} selected={open ? shown : null} onSelect={pick} />
      </div>
    </UltraFrame>
  );
}
