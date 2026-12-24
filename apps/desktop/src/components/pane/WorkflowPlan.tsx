// An Ultra Workflow's goal and plan. The orchestrator is pinned on top with its state; below it, one row per task in
// dependency order with its state as an icon, its profile and a way to its session. A row opens to show the task's
// detail, what it waits for and the orchestrator's note. Finished tasks fold away, closed by default
import { useState } from "react";
import { ArrowUpRight, ChevronRight, CircleCheck, RotateCcw, Workflow } from "lucide-react";

import { useT } from "@/i18n";
import type { SessionStatus, UltraState, UltraTask, WorkflowRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { agentName, ProviderLogo, StatusIcon, statusLabelKey } from "../icons";
import { STATE_LABEL, TaskMark, TaskState, orderedTasks, taskState } from "./workflowParts";

/** What hovering a task shows: its state, detail, the tasks it waits for, and the orchestrator's note or the run's error */
export function taskHint(task: UltraTask, state: string, after: (ids: string) => string): string {
  const failed = task.status === "ended" && task.outcome !== null && task.outcome !== "done";
  return [state, task.detail, task.depends_on.length > 0 ? after(task.depends_on.join(", ")) : "", task.note ?? "", failed ? (task.error ?? "") : ""]
    .filter((line) => line.trim() !== "")
    .join("\n");
}

/** The orchestrator's profile, as the profile list names it */
export function OrchestratorProfile({ ultra }: { ultra: UltraState }) {
  const t = useT();
  const label = useStore((s) => s.profiles.find((p) => p.name === ultra.orchestrator_profile)?.label || ultra.orchestrator_profile);
  return <span>{t("subagent.wfOrchestrator", { profile: label })}</span>;
}

/** A profile as a small chip: the agent's logo, and the name when there is room */
function ProfileChip({ profile }: { profile: string }) {
  const p = useStore((s) => s.profiles.find((x) => x.name === profile));
  const agent = p?.agent ?? profile;
  const label = p ? (p.name === p.agent ? agentName(p.agent) : p.label || p.name) : profile;
  return (
    <span title={label} className="flex shrink-0 items-center gap-1.5 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
      <ProviderLogo agent={agent} className="size-3" />
      <span className="hidden max-w-28 truncate @xs:inline">{label}</span>
    </span>
  );
}

function OpenButton({ title, onOpen }: { title: string; onOpen: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={t("subagent.wfOpen", { title })}
      title={t("subagent.wfOpen", { title })}
      className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
    >
      <ArrowUpRight className="size-3.5" aria-hidden />
    </button>
  );
}

const NO_STATUS: SessionStatus = "idle";

/** The orchestrator, pinned above the plan: its session's state, its profile, Plyfold's restarts, and a way to it */
function OrchestratorRow({ ultra, running, onOpen }: { ultra: UltraState; running: boolean; onOpen?: (session: string) => void }) {
  const t = useT();
  const id = ultra.orchestrator;
  const status = useStore((s) => (id ? s.records[id]?.status : undefined)) ?? NO_STATUS;
  const label = t("subagent.wfOrchestratorRow");
  const followUps = ultra.restarts + ultra.wakes + ultra.nudges;
  return (
    <div className="@container flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 hover:bg-accent">
      <Workflow className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 grow truncate font-medium text-foreground">{label}</span>
      {id && running ? (
        <span title={t(statusLabelKey(status))} className="flex shrink-0">
          <StatusIcon status={status} />
        </span>
      ) : null}
      {followUps > 0 && (
        <span
          className="flex shrink-0 items-center gap-0.5 font-mono text-muted-foreground tabular"
          title={t("subagent.wfOrchestratorFollowUps", { restarts: ultra.restarts, wakes: ultra.wakes, nudges: ultra.nudges })}
        >
          <RotateCcw className="size-3" aria-hidden />
          {followUps}
        </span>
      )}
      <ProfileChip profile={ultra.orchestrator_profile} />
      {id && onOpen && <OpenButton title={label} onOpen={() => onOpen(id)} />}
    </div>
  );
}

function TaskRow({
  task,
  tasks,
  running,
  profile,
  onOpen,
}: {
  task: UltraTask;
  tasks: readonly UltraTask[];
  running: boolean;
  profile: string | null;
  onOpen?: (session: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const state = taskState(task, tasks, running);
  const hint = taskHint(task, t(STATE_LABEL[state]), (ids) => t("subagent.wfTaskAfter", { ids }));
  const session = task.session;
  return (
    <li className="rounded-md">
      <div className="@container flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 hover:bg-accent">
        <button
          type="button"
          aria-expanded={open}
          aria-label={t("subagent.wfDetails", { title: task.title })}
          title={hint}
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 grow items-center gap-2 text-left"
        >
          <ChevronRight
            className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none", open && "rotate-90")}
            aria-hidden
          />
          <TaskMark state={state} />
          <span className={cn("min-w-0 grow truncate", state === "skipped" ? "text-muted-foreground" : "text-foreground")}>{task.title}</span>
        </button>
        {task.runs > 1 && (
          <span className="flex shrink-0 items-center gap-0.5 font-mono text-muted-foreground tabular" title={t("subagent.wfTaskRuns", { count: task.runs })}>
            <RotateCcw className="size-3" aria-hidden />
            {task.runs}
          </span>
        )}
        {profile && <ProfileChip profile={profile} />}
        {session && onOpen && <OpenButton title={task.title} onOpen={() => onOpen(session)} />}
      </div>
      {open && <TaskDetails task={task} tasks={tasks} running={running} state={state} />}
    </li>
  );
}

function TaskDetails({ task, tasks, running, state }: { task: UltraTask; tasks: readonly UltraTask[]; running: boolean; state: TaskState }) {
  const t = useT();
  const failed = state === "failed" || state === "stopped";
  return (
    <div className="flex flex-col gap-2 py-1 pr-2 pb-2 pl-8">
      <span className="text-muted-foreground">{t(STATE_LABEL[state])}</span>
      {task.detail && <p className="m-0 max-h-40 overflow-auto wrap-anywhere whitespace-pre-wrap text-foreground">{task.detail}</p>}
      {task.depends_on.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground">{t("subagent.wfTaskDependsOn")}</span>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {task.depends_on.map((id) => {
              const dep = tasks.find((x) => x.id === id);
              return (
                <li key={id} className="flex min-w-0 items-center gap-2">
                  {dep && <TaskMark state={taskState(dep, tasks, running)} />}
                  <span className="min-w-0 truncate text-foreground">{dep?.title ?? id}</span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {task.note && (
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground">{t("subagent.wfTaskNote")}</span>
          <p className="m-0 wrap-anywhere whitespace-pre-wrap text-foreground">{task.note}</p>
        </div>
      )}
      {failed && task.error && <p className="m-0 wrap-anywhere whitespace-pre-wrap text-error">{task.error}</p>}
      {task.branch && <span className="truncate font-mono text-muted-foreground">{task.branch}</span>}
    </div>
  );
}

/** The profile a task runs on: its session's, else the one the plan names */
function taskProfile(task: UltraTask, workflow: Pick<WorkflowRecord, "agents">): string | null {
  const session = task.session;
  return (session ? workflow.agents.find((a) => a.session === session)?.profile : undefined) ?? task.profile;
}

export function UltraPlan({ workflow, onOpen }: { workflow: WorkflowRecord; onOpen?: (session: string) => void }) {
  const t = useT();
  const [showFinished, setShowFinished] = useState(false);
  const ultra = workflow.ultra;
  if (!ultra) return null;
  const running = workflow.status === "running";
  const { open, finished } = orderedTasks(ultra.tasks, running);
  const row = (task: UltraTask) => (
    <TaskRow key={task.id} task={task} tasks={ultra.tasks} running={running} profile={taskProfile(task, workflow)} onOpen={onOpen} />
  );
  return (
    <div className="flex flex-col gap-0.5 border-t px-1 py-1">
      <OrchestratorRow ultra={ultra} running={running} onOpen={onOpen} />
      {ultra.tasks.length === 0 && running && <p className="m-0 px-1.5 py-1 text-muted-foreground">{t("subagent.wfPlanEmpty")}</p>}
      {open.length > 0 && <ol className="m-0 flex list-none flex-col p-0">{open.map(row)}</ol>}
      {finished.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={showFinished}
            onClick={() => setShowFinished((v) => !v)}
            className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-muted-foreground hover:bg-accent"
          >
            <ChevronRight className={cn("size-3.5 shrink-0 transition-transform motion-reduce:transition-none", showFinished && "rotate-90")} aria-hidden />
            <CircleCheck className="size-3.5 shrink-0" aria-hidden />
            {t("subagent.wfTasksFinished", { count: finished.length })}
          </button>
          {showFinished && <ol className="m-0 flex list-none flex-col p-0">{finished.map(row)}</ol>}
        </>
      )}
    </div>
  );
}
