// The parts of an Ultra Workflow's plan its tab is made of (UltraPane): what a task is about, and who works on it
import { useT } from "@/i18n";
import type { UltraState, UltraTask, WorkflowRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { agentName, ProviderLogo } from "../icons";
import { TaskMark, taskState, type TaskState } from "./workflowParts";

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

/** A profile as a small chip: the agent's logo, and the name when there is room (`bare`: the logo and name alone) */
export function ProfileChip({ profile, bare = false }: { profile: string; bare?: boolean }) {
  const p = useStore((s) => s.profiles.find((x) => x.name === profile));
  const agent = p?.agent ?? profile;
  const label = p ? (p.name === p.agent ? agentName(p.agent) : p.label || p.name) : profile;
  return (
    <span
      title={label}
      className={cn("flex min-w-0 items-center gap-1.5 text-muted-foreground", !bare && "shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px]")}
    >
      <ProviderLogo agent={agent} className="size-3 shrink-0" />
      <span className={cn("max-w-28 truncate", !bare && "hidden @xs:inline")}>{label}</span>
    </span>
  );
}

/** What a task is about: its detail, what it waits for, the orchestrator's note, and why a run failed */
export function TaskDetails({ task, tasks, running, state }: { task: UltraTask; tasks: readonly UltraTask[]; running: boolean; state: TaskState }) {
  const t = useT();
  const failed = state === "failed" || state === "stopped";
  return (
    <div className="flex flex-col gap-3">
      {task.detail && <p className="m-0 wrap-anywhere whitespace-pre-wrap text-foreground">{task.detail}</p>}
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
export function taskProfile(task: UltraTask, workflow: Pick<WorkflowRecord, "agents">): string | null {
  const session = task.session;
  return (session ? workflow.agents.find((a) => a.session === session)?.profile : undefined) ?? task.profile;
}
