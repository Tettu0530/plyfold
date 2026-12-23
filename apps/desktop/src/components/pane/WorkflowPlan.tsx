// An Ultra Workflow's goal and plan. The plan is one row per task with its state as an icon; the task's detail, what
// it waits for and the orchestrator's note are on hover, and a task with a session opens it
import { Circle, CircleCheck, CircleDashed, CircleSlash, CircleX } from "lucide-react";

import { useT, type MessageKey } from "@/i18n";
import type { UltraState, UltraTask, UltraTaskStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { Spinner } from "../icons";

const TASK_LABEL: Record<UltraTaskStatus, MessageKey> = {
  planned: "subagent.wfTaskPlanned",
  running: "subagent.wfTaskRunning",
  ended: "subagent.wfTaskEnded",
  done: "subagent.wfTaskDone",
  skipped: "subagent.wfTaskSkipped",
};

/** A run that ended badly shows as failed until the orchestrator judges it */
const failed = (task: UltraTask) => task.status === "ended" && task.outcome !== null && task.outcome !== "done";

function TaskMark({ task }: { task: UltraTask }) {
  const t = useT();
  const label = t(TASK_LABEL[task.status]);
  const props = { className: "size-3.5 shrink-0", "aria-label": label, role: "img" } as const;
  if (task.status === "running") return <Spinner {...props} className={cn(props.className, "text-working")} />;
  if (failed(task)) return <CircleX {...props} className={cn(props.className, "text-error")} />;
  if (task.status === "ended") return <CircleDashed {...props} className={cn(props.className, "text-permission")} />;
  if (task.status === "done") return <CircleCheck {...props} className={cn(props.className, "text-muted-foreground")} />;
  if (task.status === "skipped") return <CircleSlash {...props} className={cn(props.className, "text-muted-foreground")} />;
  return <Circle {...props} className={cn(props.className, "text-muted-foreground")} />;
}

/** What hovering a task shows: its detail, the tasks it waits for, and the orchestrator's note or the run's error */
export function taskHint(task: UltraTask, after: (ids: string) => string): string {
  return [task.detail, task.depends_on.length > 0 ? after(task.depends_on.join(", ")) : "", task.note ?? "", failed(task) ? (task.error ?? "") : ""]
    .filter((line) => line.trim() !== "")
    .join("\n");
}

export function UltraGoal({ goal }: { goal: string }) {
  return <p className="m-0 max-h-40 overflow-y-auto text-xs whitespace-pre-wrap wrap-anywhere text-foreground">{goal}</p>;
}

/** The orchestrator's profile, as the profile list names it */
export function OrchestratorProfile({ ultra }: { ultra: UltraState }) {
  const t = useT();
  const label = useStore((s) => s.profiles.find((p) => p.name === ultra.orchestrator_profile)?.label || ultra.orchestrator_profile);
  return <span>{t("subagent.wfOrchestrator", { profile: label })}</span>;
}

export function UltraPlan({ ultra, onOpen }: { ultra: UltraState; onOpen?: (session: string) => void }) {
  const t = useT();
  if (ultra.tasks.length === 0) return null;
  const after = (ids: string) => t("subagent.wfTaskAfter", { ids });
  return (
    <ol className="m-0 flex list-none flex-col gap-0.5 p-0">
      {ultra.tasks.map((task) => {
        const hint = taskHint(task, after);
        const session = task.session;
        return (
          <li key={task.id}>
            <button
              type="button"
              disabled={!session || !onOpen}
              onClick={() => session && onOpen?.(session)}
              title={hint || undefined}
              className="flex w-full min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left text-xs hover:bg-accent disabled:hover:bg-transparent"
            >
              <TaskMark task={task} />
              <span className={cn("min-w-0 grow truncate", task.status === "skipped" ? "text-muted-foreground" : "text-foreground")}>{task.title}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}
