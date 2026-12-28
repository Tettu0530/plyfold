// The parts of a workflow that need no store: the phone's page (src/remote) draws them too
import {
  Check,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleSlash,
  CircleX,
  Clock,
  FilePen,
  FileSearch,
  FolderOutput,
  Network,
  ShieldOff,
  ShieldQuestion,
  Square,
  SquareTerminal,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useT, type MessageKey } from "@/i18n";
import { seconds, tokens } from "@/lib/format";
import type { UltraTask, WorkflowAccess, WorkflowAgent, WorkflowQuestion, WorkflowRecord, WorkflowStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Spinner } from "../agentLogo";
import { Segmented } from "../Segmented";
import { useNow } from "./useNow";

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

export const STATUS_KEY = {
  pending: "subagent.wfStatusPending",
  running: "subagent.wfStatusRunning",
  done: "subagent.wfStatusDone",
  failed: "subagent.wfStatusFailed",
  stopped: "subagent.wfStatusStopped",
  denied: "subagent.wfStatusDenied",
} as const;

export function StatusSign({ status, className = "size-3.5" }: { status: WorkflowStatus; className?: string }) {
  if (status === "pending") return <ShieldQuestion className={cn(className, "text-permission")} aria-hidden />;
  if (status === "running") return <Spinner className={cn(className, "text-working")} aria-hidden />;
  if (status === "failed") return <CircleX className={cn(className, "text-error")} aria-hidden />;
  const Icon = status === "done" ? CircleCheck : status === "stopped" ? Square : Circle;
  return <Icon className={cn(className, status === "stopped" && "size-3", "text-muted-foreground")} aria-hidden />;
}

export function StatusMark({ status }: { status: WorkflowStatus }) {
  const t = useT();
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1 text-xs",
        status === "failed" ? "text-error" : status === "pending" ? "text-permission" : "text-muted-foreground",
      )}
    >
      <StatusSign status={status} />
      {t(STATUS_KEY[status])}
    </span>
  );
}

/** A section that opens on click: the script, the log, the result */
export function Fold({ label, children, defaultOpen = false }: { label: string; children: () => React.ReactNode; defaultOpen?: boolean }) {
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

export function Code({ text }: { text: string }) {
  return <pre className="m-0 max-h-72 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap text-foreground">{text}</pre>;
}

export const agentDone = (a: WorkflowAgent) => !a.session.startsWith("pending:") && a.finished_at !== null;

export interface Group {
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

/**
 * Time from `start` to `end`, or to now while `end` is null. Its own clock, so only this text redraws as it ticks:
 * tenths for its first minute, then seconds
 */
export function Elapsed({ start, end, className }: { start: number; end: number | null; className?: string }) {
  const now = useNow(end === null, start);
  return <span className={className}>{seconds(Math.max(0, (end ?? now) - start))}</span>;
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
export const WORKFLOW_SENDER = /^(?:Workflow|Superweave): /;
export const isWorkflowSender = (peer: { id: string; title: string }) => /^w[A-Za-z0-9_-]+$/.test(peer.id) && WORKFLOW_SENDER.test(peer.title);

const ACCESS: WorkflowAccess[] = ["read_only", "workspace_write", "full_access", "unrestricted"];
/** The most a level allows */
export const ACCESS_ICON: Record<WorkflowAccess, LucideIcon> = {
  read_only: FileSearch,
  workspace_write: FilePen,
  full_access: SquareTerminal,
  unrestricted: ShieldOff,
};
export const ACCESS_LABEL = {
  read_only: "subagent.wfAccessReadOnly",
  workspace_write: "subagent.wfAccessWorkspaceWrite",
  full_access: "subagent.wfAccessFullAccess",
  unrestricted: "subagent.wfAccessUnrestricted",
} as const;
/** What a sandbox level allows: each row from the level at `from` up */
const CAPABILITIES = [
  { label: "subagent.wfCapRead", Icon: FileSearch, from: 0 },
  { label: "subagent.wfCapEdit", Icon: FilePen, from: 1 },
  { label: "subagent.wfCapRun", Icon: SquareTerminal, from: 2 },
  { label: "subagent.wfCapOutside", Icon: FolderOutput, from: 3 },
] as const;

/** What the person reads before the level without limits is chosen */
function UnrestrictedDialog({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
  const t = useT();
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      {/* Above the popover the picker may be in (z-58) */}
      <DialogContent
        role="alertdialog"
        className="z-[60] sm:max-w-md"
        overlayClassName="z-[60]"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          cancel.current?.focus();
        }}
      >
        <DialogHeader className="text-left">
          <DialogTitle className="flex items-center gap-2 text-base">
            <TriangleAlert className="size-4 shrink-0 text-permission" aria-hidden />
            {t("subagent.wfUnrestrictedTitle")}
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">{t("subagent.wfUnrestrictedBody")}</DialogDescription>
        </DialogHeader>
        <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-xs">
          <li>{t("subagent.wfUnrestrictedFiles")}</li>
          <li>{t("subagent.wfUnrestrictedHidden")}</li>
        </ul>
        <DialogFooter>
          <Button ref={cancel} type="button" size="sm" variant="ghost" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button type="button" size="sm" variant="destructive" onClick={onConfirm}>
            <ShieldOff className="size-3.5" aria-hidden />
            {t("subagent.wfUnrestrictedUse")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** `unrestricted`: whether the level without limits is offered. The phone offers it only when the computer chose it */
export function AccessPicker({
  value,
  onChange,
  unrestricted = true,
}: {
  value: WorkflowAccess;
  onChange: (v: WorkflowAccess) => void;
  unrestricted?: boolean;
}) {
  const t = useT();
  const [asking, setAsking] = useState(false);
  const level = ACCESS.indexOf(value);
  return (
    <div className="flex flex-col gap-2">
      <Segmented
        label={t("subagent.wfAccess")}
        value={value}
        onChange={(a) => (a === "unrestricted" && value !== a ? setAsking(true) : onChange(a))}
        className="w-fit max-w-full flex-wrap"
        options={ACCESS.filter((a) => unrestricted || a !== "unrestricted").map((a) => ({ value: a, label: t(ACCESS_LABEL[a]) }))}
      />
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {CAPABILITIES.map(({ label, Icon, from }) => {
          const allowed = level >= from;
          return (
            <li key={label} className="flex items-center gap-2 text-xs">
              <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className={allowed ? "text-foreground" : "text-muted-foreground"}>{t(label)}</span>
              {allowed ? (
                <Check className="ml-auto size-3.5 shrink-0 text-working" aria-label={t("subagent.wfCapAllowed")} />
              ) : (
                <X className="ml-auto size-3.5 shrink-0 text-muted-foreground" aria-label={t("subagent.wfCapDeclined")} />
              )}
            </li>
          );
        })}
      </ul>
      {asking && (
        <UnrestrictedDialog
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            onChange("unrestricted");
          }}
        />
      )}
    </div>
  );
}

/** The commands the program may run, shown before the person allows it */
/** `wrap`: each in full, where there is no hover to show the rest */
export function CommandList({ workflow, wrap = false }: { workflow: WorkflowRecord; wrap?: boolean }) {
  const t = useT();
  const commands = workflow.governance.commands ?? [];
  if (commands.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <span className="flex items-center gap-1 text-xs text-muted-foreground">
        <SquareTerminal className="size-3.5" aria-hidden />
        {t("subagent.wfCommands")}
      </span>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {commands.map((c) => (
          <li key={c} className={cn("font-mono text-xs text-foreground", wrap ? "wrap-anywhere" : "truncate")} title={c}>
            {c}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Its limits, on one line: sessions, budget, profiles */
export function Limits({ workflow, profiles, withAccess = false }: { workflow: WorkflowRecord; profiles: string[]; withAccess?: boolean }) {
  const t = useT();
  const g = workflow.governance;
  const budget = g.budget_tokens;
  return (
    <span className="flex flex-wrap gap-x-3 font-mono text-xs text-muted-foreground tabular">
      {withAccess && <span className="font-sans">{t(ACCESS_LABEL[g.access])}</span>}
      {g.max_sessions > 0 && <span>{t("subagent.wfMaxSessions", { count: g.max_sessions })}</span>}
      {budget !== null && workflow.status === "pending" && <span>{t("subagent.wfBudget", { tokens: tokens(budget) })}</span>}
      {workflow.status !== "pending" &&
        (budget !== null ? (
          <span>{t("subagent.wfTokens", { used: tokens(workflow.tokens), budget: tokens(budget) })}</span>
        ) : (
          workflow.tokens > 0 && <span>{t("subagent.wfTokensUsed", { used: tokens(workflow.tokens) })}</span>
        ))}
      {profiles.length > 0 && (
        <span className="flex flex-wrap gap-x-2 font-sans" title={t("subagent.wfProfiles")}>
          {profiles.map((l) => (
            <span key={l}>{l}</span>
          ))}
        </span>
      )}
    </span>
  );
}

/**
 * What a task's row shows, from its stored status, its dependencies and whether the workflow still runs:
 * - blocked: planned, some task it depends on is not done
 * - ready: planned, everything it depends on is done, not started yet
 * - queued: started, waiting for a free place (no session yet)
 * - working: its session works
 * - review: its run ended well; the orchestrator has not judged it
 * - failed / stopped: its run ended badly and was not judged yet (or the workflow ended while it ran)
 * - done / skipped: judged
 */
export type TaskState = "blocked" | "ready" | "queued" | "working" | "review" | "failed" | "stopped" | "done" | "skipped";

export function taskState(task: UltraTask, tasks: readonly UltraTask[], running = true): TaskState {
  switch (task.status) {
    case "done":
      return "done";
    case "skipped":
      return "skipped";
    case "running":
      if (!running) return "stopped";
      return task.session ? "working" : "queued";
    case "ended":
      if (task.outcome === "done") return "review";
      return task.outcome === "stopped" ? "stopped" : "failed";
    case "planned": {
      const met = task.depends_on.every((id) => tasks.some((t) => t.id === id && t.status === "done"));
      return met ? "ready" : "blocked";
    }
  }
}

export const STATE_LABEL: Record<TaskState, MessageKey> = {
  blocked: "subagent.wfTaskBlocked",
  ready: "subagent.wfTaskReady",
  queued: "subagent.wfTaskQueued",
  working: "subagent.wfTaskWorking",
  review: "subagent.wfTaskEnded",
  failed: "subagent.wfStatusFailed",
  stopped: "subagent.wfStatusStopped",
  done: "subagent.wfTaskDone",
  skipped: "subagent.wfTaskSkipped",
};

const STATE_ICON: Record<Exclude<TaskState, "working">, { Icon: LucideIcon; color: string }> = {
  blocked: { Icon: CircleDashed, color: "text-muted-foreground" },
  ready: { Icon: Circle, color: "text-muted-foreground" },
  queued: { Icon: Clock, color: "text-muted-foreground" },
  review: { Icon: CircleDot, color: "text-muted-foreground" },
  failed: { Icon: CircleX, color: "text-error" },
  stopped: { Icon: Square, color: "text-muted-foreground" },
  done: { Icon: CircleCheck, color: "text-muted-foreground" },
  skipped: { Icon: CircleSlash, color: "text-muted-foreground" },
};

/** Done and skipped tasks fold away */
export const isFinished = (state: TaskState) => state === "done" || state === "skipped";

/**
 * The tasks in the order they can run: a task after every task it depends on, otherwise in plan order (a dependency
 * the plan does not have is ignored). Split into those still open and those finished, each keeping that order
 */
export function orderedTasks(tasks: readonly UltraTask[], running = true): { open: UltraTask[]; finished: UltraTask[] } {
  const ids = new Set(tasks.map((t) => t.id));
  const placed = new Set<string>();
  const order: UltraTask[] = [];
  let left = [...tasks];
  while (left.length > 0) {
    const next = left.find((t) => t.depends_on.every((d) => placed.has(d) || !ids.has(d)));
    // A cycle (the engine refuses one): what is left keeps its plan order
    if (!next) {
      order.push(...left);
      break;
    }
    order.push(next);
    placed.add(next.id);
    left = left.filter((t) => t !== next);
  }
  const open: UltraTask[] = [];
  const finished: UltraTask[] = [];
  for (const task of order) (isFinished(taskState(task, tasks, running)) ? finished : open).push(task);
  return { open, finished };
}

export function TaskMark({ state }: { state: TaskState }) {
  const t = useT();
  const label = t(STATE_LABEL[state]);
  if (state === "working") return <Spinner className="size-3.5 shrink-0 text-working" role="img" aria-label={label} />;
  const { Icon, color } = STATE_ICON[state];
  return <Icon className={cn("size-3.5 shrink-0", color, state === "stopped" && "size-3")} role="img" aria-label={label} />;
}

export function UltraGoal({ goal }: { goal: string }) {
  return <p className="m-0 max-h-40 overflow-y-auto text-xs whitespace-pre-wrap wrap-anywhere text-foreground">{goal}</p>;
}

/** What the answer is from the picks and the written text, or null while there is nothing to send */
export function answerOf(question: WorkflowQuestion, picked: string[], written: string): string | string[] | null {
  const text = question.other ? written.trim() : "";
  if (question.multiple) {
    const all = text ? [...picked, text] : picked;
    return all.length ? all : null;
  }
  return text || picked[0] || null;
}

/** Drawn anew for each question (a key). `onAnswer` and `onStop` throw when it did not work */
export function QuestionCard({
  title,
  question,
  className,
  onAnswer,
  onStop,
}: {
  title: string;
  question: WorkflowQuestion;
  className?: string;
  onAnswer: (answer: string | string[]) => Promise<void>;
  onStop: () => Promise<void>;
}) {
  const t = useT();
  const heading = useId();
  const [picked, setPicked] = useState<string[]>([]);
  const [written, setWritten] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const answer = answerOf(question, picked, written);

  const run = (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    action()
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };

  return (
    <form
      aria-labelledby={heading}
      className={cn("flex max-h-[45vh] min-h-0 flex-col gap-3 nested-surface-3 border border-permission/35 bg-card text-sm", className)}
      onSubmit={(event) => {
        event.preventDefault();
        if (answer != null) run(() => onAnswer(answer));
      }}
    >
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain">
        <div className="flex items-start gap-2">
          <Network className="mt-0.5 size-4 shrink-0 text-permission" aria-hidden />
          <div className="min-w-0">
            <p className="m-0 text-xs text-muted-foreground wrap-anywhere">{t("subagent.wfQuestionFrom", { title })}</p>
            <p id={heading} className="m-0 font-medium whitespace-pre-wrap wrap-anywhere" role="status">
              {question.question}
            </p>
          </div>
        </div>
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-1.5">
          {question.options.map((option) => {
            const checked = picked.includes(option.label);
            return (
              <button
                key={option.label}
                type="button"
                aria-pressed={checked}
                onClick={() => {
                  setError("");
                  setPicked((current) =>
                    question.multiple ? (checked ? current.filter((l) => l !== option.label) : [...current, option.label]) : checked ? [] : [option.label],
                  );
                  // One answer: a choice replaces what was written
                  if (!question.multiple && !checked) setWritten("");
                }}
                className={cn(
                  "flex w-full items-start gap-2 rounded-md border px-2.5 py-1.5 text-left hover:bg-accent disabled:opacity-40",
                  checked ? "border-foreground/40 bg-muted" : "border-input",
                )}
              >
                <Check className={cn("mt-0.5 size-3 shrink-0", !checked && "invisible")} aria-hidden />
                <span className="min-w-0 wrap-anywhere">
                  {option.label}
                  {option.description && <span className="block text-xs whitespace-pre-wrap text-muted-foreground">{option.description}</span>}
                </span>
              </button>
            );
          })}
          {question.other && (
            <Input
              aria-label={t("subagent.wfQuestionWrite")}
              placeholder={t(question.options.length ? "subagent.wfQuestionWriteOther" : "subagent.wfQuestionWrite")}
              value={written}
              maxLength={4000}
              autoComplete="off"
              autoFocus={!question.options.length}
              onChange={(event) => {
                setError("");
                setWritten(event.target.value);
                if (!question.multiple && event.target.value.trim()) setPicked([]);
              }}
              className="h-8"
            />
          )}
        </fieldset>
      </div>
      {error && (
        <p role="alert" className="m-0 text-xs wrap-anywhere text-error">
          {error}
        </p>
      )}
      <div className="flex shrink-0 flex-wrap gap-2">
        <button
          type="submit"
          disabled={busy || answer == null}
          className="flex h-7 items-center gap-1.5 rounded-md bg-primary px-2.5 text-primary-foreground disabled:opacity-40"
        >
          <Check className="size-3.5" aria-hidden />
          {t("permission.questionSend")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => run(() => onStop())}
          className="flex h-7 items-center gap-1.5 rounded-md px-2.5 text-muted-foreground hover:bg-accent disabled:opacity-40"
        >
          <Square className="size-3.5" aria-hidden />
          {t("subagent.wfQuestionStop")}
        </button>
      </div>
    </form>
  );
}
