// What a workflow run may do: the access its sessions get (chosen when it is allowed), its limits, and the record of
// what happened under them
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/state/store";
import { useT, type MessageKey } from "@/i18n";
import type { AuditEntry, WorkflowRecord } from "@/lib/types";
import { Limits } from "./workflowParts";

export function GovernanceLimits({ workflow, withAccess }: { workflow: WorkflowRecord; withAccess?: boolean }) {
  const labels = useStore(useShallow((s) => workflow.governance.profiles.map((name) => s.profiles.find((p) => p.name === name)?.label || name)));
  return <Limits workflow={workflow} profiles={labels} withAccess={withAccess} />;
}

const KIND_LABEL: Record<string, MessageKey> = {
  allowed: "subagent.wfAuditAllowed",
  continued: "subagent.wfAuditContinued",
  started: "subagent.wfAuditStarted",
  ended: "subagent.wfAuditEnded",
  declined: "subagent.wfAuditDeclined",
  budget: "subagent.wfAuditBudget",
  asked: "subagent.wfAuditAsked",
  answered: "subagent.wfAuditAnswered",
  state: "subagent.wfAuditState",
  command: "subagent.wfAuditCommand",
  reask: "subagent.wfAuditReask",
  retry: "subagent.wfAuditRetry",
  tool: "subagent.wfAuditTool",
  wake: "subagent.wfAuditWake",
  nudge: "subagent.wfAuditNudge",
  time_limit: "subagent.wfAuditTimeLimit",
  done: "subagent.wfStatusDone",
  failed: "subagent.wfStatusFailed",
  stopped: "subagent.wfStatusStopped",
};

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function AuditList({ audit }: { audit: AuditEntry[] }) {
  const t = useT();
  // Each session once (the record can hold a thousand lines), and the titles only of those
  const ids = useMemo(() => [...new Set(audit.flatMap((a) => (a.session ? [a.session] : [])))], [audit]);
  const titles = useStore(useShallow((s) => ids.map((id) => s.records[id]?.title || "")));
  const titleById = useMemo(() => new Map(ids.map((id, i) => [id, titles[i]])), [ids, titles]);
  const titleOf = audit.map((a) => (a.session ? (titleById.get(a.session) ?? "") : ""));
  return (
    <ol className="m-0 flex list-none flex-col gap-1 p-0 px-2.5 py-2">
      {audit.map((a, i) => {
        const label = KIND_LABEL[a.kind];
        return (
          <li key={`${a.at}-${i}`} className="flex min-w-0 gap-2">
            <time dateTime={new Date(a.at).toISOString()} className="shrink-0 font-mono text-muted-foreground tabular">
              {clock(a.at)}
            </time>
            <span
              className={
                a.kind === "declined" || a.kind === "budget" || a.kind === "failed" || a.kind === "time_limit"
                  ? "shrink-0 text-error"
                  : "shrink-0 text-foreground"
              }
            >
              {label ? t(label) : a.kind}
            </span>
            {titleOf[i] && <span className="shrink-0 truncate text-foreground">{titleOf[i]}</span>}
            {a.text && (
              <span className="min-w-0 truncate text-muted-foreground" title={a.text}>
                {a.text}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** The values a workflow's program and sessions share, one key per row */
export function StateList({ state }: { state: Record<string, unknown> }) {
  return (
    <dl className="m-0 flex flex-col gap-1 px-2.5 py-2">
      {Object.entries(state).map(([key, value]) => {
        const text = JSON.stringify(value);
        return (
          <div key={key} className="flex min-w-0 gap-2">
            <dt className="shrink-0 font-mono text-foreground">{key}</dt>
            <dd className="m-0 min-w-0 truncate font-mono text-muted-foreground" title={text}>
              {text}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
