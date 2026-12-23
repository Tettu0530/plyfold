// The "Needs you" inbox: everything across sessions that waits on the person. It keeps no copy of what it lists; the
// items are read from the session views (permission requests, agent questions), the workflow records (requests to
// allow one, plyfold.ask questions), the session records (stopped with an error) and the comparison checks (failed
// commands). Only what the person set aside without answering (a failed check, the open state) lives here
import { useMemo } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type { AgentForm, FormChoice, PermissionChoice, SessionRecord, VerifyResult, WorkflowQuestion, WorkflowRecord } from "@/lib/types";
import { useVerifications, type Verification } from "./compareChecks";
import { useStore, type State } from "./store";
import type { PendingPermission } from "./transcript";

export type InboxKind = "permission" | "question" | "workflowApproval" | "workflowQuestion" | "taskFailed" | "workflowFailed" | "error" | "checkFailed";

/** What an item belongs to beside its session: a comparison (run_group) or a workflow */
export type InboxGroupRef = { kind: "comparison"; id: string } | { kind: "workflow"; id: string } | null;

interface ItemBase {
  /** Stable across renders while the item waits */
  key: string;
  sessionId: string;
  group: InboxGroupRef;
  /** When it arrived (ms) */
  at: number;
}

export type InboxItem = ItemBase &
  (
    | { kind: "permission"; permission: PendingPermission; toolKind: string }
    | { kind: "question"; form: AgentForm }
    | { kind: "workflowApproval"; workflowId: string }
    | { kind: "workflowQuestion"; workflowId: string; question: WorkflowQuestion }
    /** A task of a running Ultra Workflow whose run failed, until the orchestrator judges or restarts it */
    | { kind: "taskFailed"; workflowId: string; taskId: string; title: string; error: string | null }
    /** A workflow that failed while the app ran */
    | { kind: "workflowFailed"; workflowId: string; error: string | null }
    | { kind: "error"; status: SessionRecord["status"] }
    | { kind: "checkFailed"; commands: string[]; results: VerifyResult[] }
  );

/** What the inbox reads; the store and the check runs, narrowed so tests can build it by hand */
export interface InboxSource {
  records: Record<string, SessionRecord>;
  /** Waiting permission requests and agent questions by session */
  pending: Record<string, { permissions: PendingPermission[]; forms: AgentForm[] }>;
  workflows: Record<string, WorkflowRecord>;
  readAttention: State["readAttention"];
  verifications: Record<string, Pick<Verification, "results" | "current">>;
  /** Failed checks set aside: the results that were showing when the person did */
  dismissedChecks: Record<string, VerifyResult[]>;
  /** Workflows seen failing (id → when), until set aside */
  failedWorkflows?: Record<string, number>;
  /** Failed task runs set aside, by item key */
  dismissedTasks?: Record<string, true>;
}

const checkKey = (group: string, session: string) => `${group}\0${session}`;

/** Sessions a workflow started, and the workflow */
function workflowOfSessions(workflows: Record<string, WorkflowRecord>): Map<string, string> {
  const of = new Map<string, string>();
  for (const w of Object.values(workflows)) for (const a of w.agents) if (!a.session.startsWith("pending:")) of.set(a.session, w.id);
  return of;
}

/** The newest "asked" entry in a workflow's record: when its current question came */
function askedAt(w: WorkflowRecord): number {
  for (let i = w.audit.length - 1; i >= 0; i--) if (w.audit[i].kind === "asked") return w.audit[i].at;
  return w.created_at;
}

/** Everything waiting on the person, newest first */
export function collectInbox(src: InboxSource): InboxItem[] {
  const items: InboxItem[] = [];
  const started = workflowOfSessions(src.workflows);
  const live = (id: string) => {
    const r = src.records[id];
    return r && !r.trashed_at ? r : null;
  };
  const groupOf = (id: string): InboxGroupRef => {
    const workflow = started.get(id);
    if (workflow) return { kind: "workflow", id: workflow };
    const group = src.records[id]?.run_group;
    return group ? { kind: "comparison", id: group } : null;
  };

  for (const [sessionId, { permissions, forms }] of Object.entries(src.pending)) {
    const record = live(sessionId);
    if (!record) continue;
    const group = groupOf(sessionId);
    for (const permission of permissions) {
      const kind = permission.toolCall.kind;
      items.push({
        kind: "permission",
        key: `permission:${sessionId}:${permission.permissionId}`,
        sessionId,
        group,
        at: permission.at ?? record.updated_at,
        permission,
        toolKind: typeof kind === "string" && kind ? kind : "other",
      });
    }
    for (const form of forms) {
      items.push({ kind: "question", key: `question:${sessionId}:${form.id}`, sessionId, group, at: form.at ?? record.updated_at, form });
    }
  }

  for (const w of Object.values(src.workflows)) {
    if (!live(w.session_id)) continue;
    const group: InboxGroupRef = { kind: "workflow", id: w.id };
    if (w.status === "pending")
      items.push({ kind: "workflowApproval", key: `workflow:${w.id}`, sessionId: w.session_id, group, at: w.created_at, workflowId: w.id });
    if (w.status === "running" && w.ultra) {
      for (const task of w.ultra.tasks) {
        if (task.status !== "ended" || !task.outcome || task.outcome === "done") continue;
        // A session that stopped with an error is listed as that already
        if (task.session && src.records[task.session]?.status === "error") continue;
        const key = `task:${w.id}:${task.id}:${task.runs}`;
        if (src.dismissedTasks?.[key]) continue;
        const sessionId = task.session ?? w.ultra.orchestrator ?? w.session_id;
        const at = (task.session ? src.records[task.session]?.updated_at : undefined) ?? w.created_at;
        items.push({ kind: "taskFailed", key, sessionId, group, at, workflowId: w.id, taskId: task.id, title: task.title, error: task.error });
      }
    }
    const failedAt = src.failedWorkflows?.[w.id];
    if (w.status === "failed" && failedAt !== undefined) {
      items.push({ kind: "workflowFailed", key: `failed:${w.id}`, sessionId: w.session_id, group, at: failedAt, workflowId: w.id, error: w.error });
    }
    if (w.status === "running" && w.question) {
      items.push({
        kind: "workflowQuestion",
        key: `ask:${w.id}:${w.question.question}`,
        sessionId: w.session_id,
        group,
        at: askedAt(w),
        workflowId: w.id,
        question: w.question,
      });
    }
  }

  for (const record of Object.values(src.records)) {
    // Set aside in the inbox or the notifications: back only once it leaves the error and returns to it
    if (record.status !== "error" || record.trashed_at || record.side_of || src.readAttention[record.id]?.status === "error") continue;
    items.push({ kind: "error", key: `error:${record.id}`, sessionId: record.id, group: groupOf(record.id), at: record.updated_at, status: record.status });
  }

  for (const [group, run] of Object.entries(src.verifications)) {
    for (const [sessionId, results] of Object.entries(run.results)) {
      const record = live(sessionId);
      if (!record || run.current[sessionId] || src.dismissedChecks[checkKey(group, sessionId)] === results) continue;
      const commands = results.filter((r) => r.status === "failed" || r.status === "timeout").map((r) => r.command);
      if (!commands.length) continue;
      items.push({
        kind: "checkFailed",
        key: `check:${group}:${sessionId}`,
        sessionId,
        group: { kind: "comparison", id: group },
        at: record.updated_at,
        commands,
        results,
      });
    }
  }

  return items.sort((a, b) => b.at - a.at);
}

/** The number the inbox button and the Dock badge show */
export const inboxCount = (items: readonly InboxItem[]) => items.length;

export interface InboxSessionGroup {
  sessionId: string;
  /** The newest item's time */
  at: number;
  items: InboxItem[];
}

export interface InboxGroup {
  /** "comparison:<id>", "workflow:<id>", or "session:<id>" for a session outside both */
  key: string;
  ref: InboxGroupRef;
  at: number;
  sessions: InboxSessionGroup[];
}

/** Items by comparison or workflow, then by session; groups and sessions newest first, items oldest first (as they came) */
export function groupInbox(items: readonly InboxItem[]): InboxGroup[] {
  const groups = new Map<string, InboxGroup>();
  for (const item of items) {
    const key = item.group ? `${item.group.kind}:${item.group.id}` : `session:${item.sessionId}`;
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { key, ref: item.group, at: item.at, sessions: [] }));
    group.at = Math.max(group.at, item.at);
    let session = group.sessions.find((s) => s.sessionId === item.sessionId);
    if (!session) group.sessions.push((session = { sessionId: item.sessionId, at: item.at, items: [] }));
    session.at = Math.max(session.at, item.at);
    session.items.push(item);
  }
  const out = [...groups.values()].sort((a, b) => b.at - a.at);
  for (const g of out) {
    g.sessions.sort((a, b) => b.at - a.at);
    for (const s of g.sessions) s.items.sort((a, b) => a.at - b.at);
  }
  return out;
}

export interface AllowTarget {
  sessionId: string;
  permission: PendingPermission;
  /** The option that allows it once */
  optionId: string;
}

/** Permission requests in a group that "Allow all" may answer for one tool kind: those that can be allowed once */
export function allowAllTargets(group: InboxGroup, toolKind: string): AllowTarget[] {
  const out: AllowTarget[] = [];
  for (const s of group.sessions) {
    for (const item of s.items) {
      if (item.kind !== "permission" || item.toolKind !== toolKind) continue;
      const once = allowOnce(item.permission.options);
      if (once) out.push({ sessionId: s.sessionId, permission: item.permission, optionId: once.option_id });
    }
  }
  return out;
}

/** Tool kinds in a group with more than one request that can be allowed, which get an "Allow all" */
export function allowAllKinds(group: InboxGroup): { toolKind: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const s of group.sessions)
    for (const item of s.items)
      if (item.kind === "permission" && allowOnce(item.permission.options)) counts.set(item.toolKind, (counts.get(item.toolKind) ?? 0) + 1);
  return [...counts].filter(([, count]) => count > 1).map(([toolKind, count]) => ({ toolKind, count }));
}

export const allowOnce = (options: PermissionChoice[]) => options.find((o) => o.kind === "allow_once");

/** Answer every confirmed request with its "allow once" option; one that fails (already answered) leaves the rest */
export async function allowAll(targets: readonly AllowTarget[], respond: (sessionId: string, permissionId: string, optionId: string) => Promise<void>) {
  await Promise.allSettled(targets.map((t) => respond(t.sessionId, t.permission.permissionId, t.optionId)));
}

/** What a permission request is about in one line: its title, else the command it runs */
export function permissionText(p: PendingPermission): string {
  const input = p.toolCall.rawInput as Record<string, unknown> | undefined;
  const raw = input?.command ?? input?.cmd ?? input?.CommandLine;
  const command = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.join(" ") : "";
  return p.title || command;
}

/** The one choice an agent's question asks for, when it is that simple: a single field with a list to pick from */
export function singleChoice(form: AgentForm): { field: string; choices: FormChoice[] } | null {
  const fields = Object.entries(form.schema.properties);
  if (fields.length !== 1) return null;
  const [field, spec] = fields[0];
  if (spec.type !== "string") return null;
  const choices = spec.oneOf?.length ? spec.oneOf : spec.enum?.map((value) => ({ const: value }));
  return choices?.length ? { field, choices } : null;
}

/** A workflow question answered by picking one option (written answers and several picks open the session) */
export const simpleWorkflowQuestion = (q: WorkflowQuestion) => !q.multiple && q.options.length > 0;

interface InboxUi {
  open: boolean;
  dismissedChecks: Record<string, VerifyResult[]>;
  dismissedTasks: Record<string, true>;
}

/** Whether the inbox is open (the shortcut toggles it), and the failed checks and task runs set aside */
export const useInboxUi = create<InboxUi>(() => ({ open: false, dismissedChecks: {}, dismissedTasks: {} }));

/** Set aside a failed task run (a new run of the task that fails is listed again) */
export const dismissTask = (key: string) => useInboxUi.setState((s) => ({ dismissedTasks: { ...s.dismissedTasks, [key]: true } }));

export const setInboxOpen = (open: boolean) => useInboxUi.setState({ open });

/** Set aside a failed check until its comparison checks again */
export function dismissCheck(group: string, sessionId: string, results: VerifyResult[]) {
  useInboxUi.setState((s) => ({ dismissedChecks: { ...s.dismissedChecks, [checkKey(group, sessionId)]: results } }));
}

const NO_PENDING: InboxSource["pending"] = {};

/** Sessions with something waiting, as a flat list of references so a streamed chunk does not count as a change */
function pendingRefs(s: State): unknown[] {
  const out: unknown[] = [];
  for (const id in s.sessions) {
    const v = s.sessions[id];
    if (v.permissions.length || v.forms.length) out.push(id, v.permissions, v.forms);
  }
  return out;
}

/** Everything waiting on the person, kept current from the store and the check runs */
export function useInboxItems(): InboxItem[] {
  const refs = useStore(useShallow(pendingRefs));
  const records = useStore((s) => s.records);
  const workflows = useStore((s) => s.workflows);
  const readAttention = useStore((s) => s.readAttention);
  const verifications = useVerifications();
  const dismissedChecks = useInboxUi((s) => s.dismissedChecks);
  const dismissedTasks = useInboxUi((s) => s.dismissedTasks);
  const failedWorkflows = useStore((s) => s.failedWorkflows);
  return useMemo(() => {
    let pending = NO_PENDING;
    if (refs.length) {
      pending = {};
      for (let i = 0; i < refs.length; i += 3)
        pending[refs[i] as string] = { permissions: refs[i + 1] as PendingPermission[], forms: refs[i + 2] as AgentForm[] };
    }
    return collectInbox({ records, pending, workflows, readAttention, verifications, dismissedChecks, dismissedTasks, failedWorkflows });
  }, [refs, records, workflows, readAttention, verifications, dismissedChecks, dismissedTasks, failedWorkflows]);
}
