// Superweave in the asking session's transcript: the run_workflow call becomes a card that asks the person to allow
// the script, then shows its phase, the sessions it started (each opens in the side panel), its log and its result
import { useEffect, useState } from "react";
import { ChevronRight, Circle, CircleCheck, CircleX, Network, ShieldQuestion, Square } from "lucide-react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { WorkflowRecord, WorkflowStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import type { ToolCall } from "@/state/transcript";
import { Spinner } from "../icons";
import { DelegatedListRow } from "./DelegatedSession";

/** Plyfold's run_workflow tool, however the agent names its MCP tools */
export function isWorkflowCall(tool: Pick<ToolCall, "toolName" | "title">): boolean {
  const name = `${tool.toolName ?? ""} ${tool.title}`;
  return /plyfold[-_]mailbox/.test(name) && /(?:^|[^a-z])run_workflow(?![a-z_])/i.test(name);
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

function StatusMark({ status }: { status: WorkflowStatus }) {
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
function Fold({ label, children, defaultOpen = false }: { label: string; children: React.ReactNode; defaultOpen?: boolean }) {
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
      {open && <div className="px-2.5 pb-2">{children}</div>}
    </div>
  );
}

function Code({ text }: { text: string }) {
  return <pre className="m-0 max-h-72 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap text-foreground">{text}</pre>;
}

export function WorkflowCard({ workflow, parentId }: { workflow: WorkflowRecord; parentId: string }) {
  const t = useT();
  const [script, setScript] = useState(workflow.script);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
  const started = workflow.sessions.filter((s) => !s.startsWith("pending:"));
  const queued = workflow.sessions.length - started.length;
  const pending = workflow.status === "pending";
  const running = workflow.status === "running";

  return (
    <div className="overflow-hidden rounded-[10px] border bg-card text-xs">
      <div className="flex min-w-0 items-center gap-2 px-2.5 py-2">
        <Network className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 grow truncate font-medium text-foreground">{workflow.title}</span>
        <StatusMark status={workflow.status} />
        {running && (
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

      {pending && (
        <div className="flex flex-col gap-2 border-t px-2.5 py-2">
          <p className="m-0 text-muted-foreground">{t("subagent.wfAsk")}</p>
          <span className="font-mono text-muted-foreground tabular">{t("subagent.wfConcurrency", { count: workflow.concurrency })}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => act(() => api.approveWorkflow(workflow.id))}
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
      {pending && (
        <Fold label={t("subagent.wfScript")} defaultOpen>
          <Code text={script || "—"} />
        </Fold>
      )}

      {workflow.phase && !pending && <p className="m-0 truncate border-t px-2.5 py-1.5 text-muted-foreground">{workflow.phase}</p>}

      {started.length > 0 && (
        <div className="flex flex-col gap-0.5 border-t px-1 py-1">
          {started.map((id) => (
            <DelegatedListRow key={id} mainId={parentId} sessionId={id} />
          ))}
          {queued > 0 && <span className="px-2 py-1 text-muted-foreground tabular">{t("subagent.wfQueued", { count: queued })}</span>}
        </div>
      )}

      {workflow.log.length > 0 && (
        <Fold label={t("subagent.wfLog")}>
          <Code text={workflow.log.join("\n")} />
        </Fold>
      )}
      {workflow.error && <p className="m-0 border-t px-2.5 py-2 wrap-anywhere whitespace-pre-wrap text-error">{workflow.error}</p>}
      {workflow.status === "done" && workflow.result != null && (
        <Fold label={t("subagent.wfResult")}>
          <Code text={JSON.stringify(workflow.result, null, 2)} />
        </Fold>
      )}
      {error && <p className="m-0 border-t px-2.5 py-2 wrap-anywhere text-error">{error}</p>}
    </div>
  );
}

/** A run_workflow call in the transcript: the workflow's card once Plyfold has answered */
export function WorkflowCall({ tool, parentId }: { tool: ToolCall; parentId?: string }) {
  const t = useT();
  const id = requestedWorkflow(tool.result);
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
