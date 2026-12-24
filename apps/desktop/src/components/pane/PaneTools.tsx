import { Activity, Check, ChevronDown, Circle, CircleHelp, CirclePause, CircleX, Globe, SquareStop, SquareTerminal } from "lucide-react";
import { useMemo, useState } from "react";

import { useT, type MessageKey } from "@/i18n";
import { cn } from "@/lib/utils";
import { backgroundShells, currentPlan, touchedFiles, type BackgroundShell, type ShellState } from "@/state/paneData";
import { localUrls } from "@/lib/urls";
import { useStore } from "@/state/store";
import { isBackgroundTaskOutcome } from "@/state/transcript";
import { Spinner } from "../icons";

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="m-0 px-1.5 pb-1 text-xs text-muted-foreground">{children}</p>;
}

/** A path shown from the session's folder when it is inside it */
export const relative = (path: string, base: string | null) => {
  if (!base) return path;
  const trimmed = base.replace(/[\\/]+$/, "");
  if (!trimmed) return path;
  if (path.startsWith(`${trimmed}/`) || path.startsWith(`${trimmed}\\`)) return path.slice(trimmed.length + 1);
  return path;
};

type BackgroundRow = Pick<BackgroundShell, "id" | "command" | "output"> & { state: ShellState | "paused"; monitor?: boolean };

const SHELL: Record<BackgroundRow["state"], { label: MessageKey; Icon: typeof Check; className: string }> = {
  running: { label: "pane.shellRunning", Icon: Spinner, className: "text-working" },
  paused: { label: "pane.backgroundPaused", Icon: CirclePause, className: "text-muted-foreground" },
  done: { label: "pane.shellDone", Icon: Check, className: "text-muted-foreground" },
  failed: { label: "pane.shellFailed", Icon: CircleX, className: "text-error" },
  stopped: { label: "pane.shellStopped", Icon: SquareStop, className: "text-muted-foreground" },
  unknown: { label: "pane.shellUnknown", Icon: CircleHelp, className: "text-muted-foreground" },
};

function ShellRow({ s, anchor, onClose }: { s: BackgroundRow; anchor: string; onClose?: () => void }) {
  const t = useT();
  const st = SHELL[s.state];
  const last = s.output.trim().split("\n").slice(-3).join("\n");
  const url = localUrls(s.output)[0];
  return (
    <div className="flex flex-col gap-1 rounded-md px-1.5 py-1.5">
      <div className="flex items-center gap-2">
        {s.monitor ? (
          <Activity className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("pane.backgroundMonitor")} />
        ) : (
          <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <span className="min-w-0 grow truncate font-mono text-xs" title={s.command}>
          {s.command}
        </span>
        <span className={cn("flex shrink-0 items-center gap-1 text-xs", st.className)}>
          <st.Icon className="size-3.5" aria-hidden />
          {t(st.label)}
        </span>
      </div>
      {last && (
        <pre className="m-0 overflow-hidden rounded-[6px] bg-background px-2 py-1 font-mono text-xs leading-5 whitespace-pre text-muted-foreground">{last}</pre>
      )}
      <div className="flex items-center gap-2">
        {s.id && <span className="font-mono text-xs text-muted-foreground">{s.id}</span>}
        {/* A dev server's address in its output can be opened in a preview pane */}
        {url && (
          <button
            type="button"
            onClick={() => {
              onClose?.();
              useStore.getState().openPreview(url, anchor);
            }}
            className="ml-auto flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Globe className="size-3" aria-hidden />
            {t("pane.preview")}
          </button>
        )}
      </div>
    </div>
  );
}

const PLAN_ICON: Record<string, { Icon: typeof Check; className: string }> = {
  completed: { Icon: Check, className: "text-muted-foreground" },
  in_progress: { Icon: Spinner, className: "text-working" },
  pending: { Icon: Circle, className: "text-muted-foreground" },
};

export function useSessionToolsData(scope: string, alive: boolean) {
  const toolsKey = useStore((s) => {
    const v = s.sessions[scope];
    return v ? `${v.historyLoaded ? 1 : 0}:${v.transcript.toolsVersion}` : "";
  });
  return useMemo(() => {
    void toolsKey;
    const transcript = useStore.getState().sessions[scope]?.transcript;
    const items = transcript?.items ?? [];
    const backgroundTasks = transcript?.backgroundTasks ?? [];
    const files = touchedFiles(items);
    const shells = backgroundShells(items, alive);
    const plan = currentPlan(items);
    const taskIds = new Set(backgroundTasks.map((task) => task.id));
    const toolCallIds = new Set(backgroundTasks.map((task) => task.toolCallId));
    const shellsById = new Map(shells.map((shell) => [shell.id, shell]));
    const shellsByCall = new Map(shells.map((shell) => [shell.toolCallId, shell]));
    const rows: { key: string; value: BackgroundRow }[] = [
      ...backgroundTasks.map((task) => {
        const shell = shellsById.get(task.id) ?? (task.toolCallId ? shellsByCall.get(task.toolCallId) : undefined);
        return {
          key: `task:${task.id}`,
          value: {
            id: task.id,
            command: shell?.command || task.description || task.name || task.id,
            output: [shell?.output, task.summary].filter(Boolean).join("\n"),
            state: task.state === "completed" ? "done" : alive || isBackgroundTaskOutcome(task.state) ? task.state : "unknown",
            monitor: task.type === "monitor",
          } satisfies BackgroundRow,
        };
      }),
      ...shells
        .filter((shell) => !toolCallIds.has(shell.toolCallId) && (!shell.id || !taskIds.has(shell.id)))
        .map((shell) => ({ key: `shell:${shell.toolCallId}`, value: shell })),
    ];
    const running = rows.filter(({ value }) => value.state === "running").length;
    const done = plan.filter((e) => e.status === "completed").length;
    return { files, rows, plan, running, done };
  }, [scope, toolsKey, alive]);
}

export function PlanList({ plan }: { plan: ReturnType<typeof currentPlan> }) {
  const t = useT();
  if (plan.length === 0) return <Empty>{t("pane.planEmpty")}</Empty>;
  return (
    <>
      {plan.map((e, i) => {
        const p = PLAN_ICON[e.status] ?? PLAN_ICON.pending;
        return (
          <div key={i} className="flex items-start gap-2 px-1.5 py-1">
            <p.Icon className={cn("mt-0.5 size-3.5 shrink-0", p.className)} aria-hidden />
            <span className={cn("text-sm leading-snug", e.status === "completed" && "text-muted-foreground line-through")}>{e.content}</span>
          </div>
        );
      })}
    </>
  );
}

/** Things still going above, the finished ones folded below (closed until opened) so they do not bury what is going */
export function ActiveFinishedList({ active, finished }: { active: React.ReactNode[]; finished: React.ReactNode[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      {active.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <p className="m-0 px-1.5 pt-1 pb-0.5 text-xs text-working">{t("pane.shellsActive", { count: active.length })}</p>
          {active}
        </div>
      )}
      {finished.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="flex items-center gap-1 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground hover:bg-accent"
          >
            <ChevronDown className={cn("size-3.5", !open && "-rotate-90")} aria-hidden />
            {t("pane.shellsFinished", { count: finished.length })}
          </button>
          {open && finished}
        </div>
      )}
    </>
  );
}

export function BackgroundShellList({ rows, anchor, onClose }: { rows: { key: string; value: BackgroundRow }[]; anchor: string; onClose?: () => void }) {
  const t = useT();
  if (rows.length === 0) return <Empty>{t("pane.shellsEmpty")}</Empty>;
  const going = (row: BackgroundRow) => row.state === "running" || row.state === "paused";
  const item = ({ key, value }: { key: string; value: BackgroundRow }) => <ShellRow key={key} s={value} anchor={anchor} onClose={onClose} />;
  return <ActiveFinishedList active={rows.filter((r) => going(r.value)).map(item)} finished={rows.filter((r) => !going(r.value)).map(item)} />;
}
