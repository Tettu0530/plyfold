// What a workflow run may do: the access its sessions get (chosen when it is allowed), its limits, and the record of
// what happened under them
import { Check, FilePen, FileSearch, FolderX, SquareTerminal, X } from "lucide-react";
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "@/state/store";
import { useT, type MessageKey } from "@/i18n";
import { tokens } from "@/lib/format";
import type { AuditEntry, WorkflowAccess, WorkflowRecord } from "@/lib/types";
import { Segmented } from "../Segmented";

const ACCESS: WorkflowAccess[] = ["read_only", "workspace_write", "full_access"];
const ACCESS_LABEL = {
  read_only: "subagent.wfAccessReadOnly",
  workspace_write: "subagent.wfAccessWorkspaceWrite",
  full_access: "subagent.wfAccessFullAccess",
} as const;
/** What a sandbox level allows: each row from the level at `from` up (anything outside the worktree, never) */
const CAPABILITIES = [
  { label: "subagent.wfCapRead", Icon: FileSearch, from: 0 },
  { label: "subagent.wfCapEdit", Icon: FilePen, from: 1 },
  { label: "subagent.wfCapRun", Icon: SquareTerminal, from: 2 },
  { label: "subagent.wfCapOutside", Icon: FolderX, from: ACCESS.length },
] as const;

export function AccessPicker({ value, onChange }: { value: WorkflowAccess; onChange: (v: WorkflowAccess) => void }) {
  const t = useT();
  const level = ACCESS.indexOf(value);
  return (
    <div className="flex flex-col gap-2">
      <Segmented
        label={t("subagent.wfAccess")}
        value={value}
        onChange={onChange}
        className="w-fit"
        options={ACCESS.map((a) => ({ value: a, label: t(ACCESS_LABEL[a]) }))}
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
    </div>
  );
}

/** The commands the program may run, shown before the person allows it */
export function CommandList({ workflow }: { workflow: WorkflowRecord }) {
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
          <li key={c} className="truncate font-mono text-xs text-foreground" title={c}>
            {c}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Its limits, on one line: sessions, budget, profiles */
export function GovernanceLimits({ workflow, withAccess = false }: { workflow: WorkflowRecord; withAccess?: boolean }) {
  const t = useT();
  const g = workflow.governance;
  const labels = useStore((s) => g.profiles.map((name) => s.profiles.find((p) => p.name === name)?.label || name).join("\n"));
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
      {labels && (
        <span className="flex flex-wrap gap-x-2 font-sans" title={t("subagent.wfProfiles")}>
          {labels.split("\n").map((l) => (
            <span key={l}>{l}</span>
          ))}
        </span>
      )}
    </span>
  );
}

const KIND_LABEL: Record<string, MessageKey> = {
  allowed: "subagent.wfAuditAllowed",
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
