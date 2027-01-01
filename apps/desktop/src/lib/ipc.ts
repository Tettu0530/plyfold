// The way to the app behind the window, which may be another computer's.
//
// A linked computer's sessions are shown beside this one's. Their ids and paths are marked with the computer they belong
// to ("pc-<link>!<id>") as they come in, so everything between here and the screen treats them like any other. A call that
// carries a marked value goes to that computer, with the marks taken off (crates/plyfold-host/src/link.rs).
import { Channel, invoke as tauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { t } from "@/i18n";
import type { AttachmentWire } from "./attachments";
import { askerOf, computerOf, markFor, plainOf } from "./computerMark";
import { baseName, isImagePath } from "./paths";
import type { EngineEvent, PendingMail, SessionRecord, WorkflowRecord } from "./types";

export { Channel };

type Args = Record<string, unknown>;

/** Commands about this computer whatever they carry: another one's screen, editor and browser are not at hand */
const HERE_ONLY = new Set(["reveal_file", "open_file_in_editor", "open_in_editor", "open_file_default"]);
/** The app's own commands, which need this computer's desktop (src-tauri/src/lib.rs). All others are the host's */
const DESKTOP = new Set([
  "browser_bounds",
  "browser_close",
  "browser_history",
  "browser_navigate",
  "browser_open",
  "browser_reload",
  "browser_show",
  "list_artifacts",
  "open_artifact_library",
  "open_artifact_view",
  "open_file_default",
  "open_file_in_editor",
  "open_in_editor",
  "open_plugins_folder",
  "open_url",
  "refresh_window_theme",
  "reveal_file",
  "reveal_path",
  "save_markdown_file",
  "set_ui_lang",
  "take_opened_packages",
]);
/** They report on a channel while they run */
const STREAMS = new Set(["start_session", "start_chat", "adopt_cli_session", "start_shell", "start_terminal"]);

/** Call this computer's app. A channel among the arguments goes beside them, for what a command reports while it runs */
function call<T>(cmd: string, args: Args): Promise<T> {
  if (DESKTOP.has(cmd)) return tauri<T>(cmd, args);
  const output = Object.values(args).find((v) => v instanceof Channel);
  if (!output) return tauri<T>("host", { cmd, args });
  return tauri<T>("host", { cmd, args: Object.fromEntries(Object.entries(args).filter(([, v]) => v !== output)), output });
}

/** Take the marks off, and say which computers they named */
function unmarked(value: unknown, found: Set<string>): unknown {
  if (typeof value === "string") {
    const pc = computerOf(value);
    if (!pc) return value;
    found.add(pc);
    return plainOf(value);
  }
  if (value instanceof Channel || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => unmarked(v, found));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unmarked(v, found)]));
}

/** What a person or an agent wrote is passed on as it is, even if it looks like a mark */
const TEXTS = new Set([
  "text",
  "title",
  "message",
  "handoff",
  "instruction",
  "command",
  "output",
  "data",
  "attachments",
  "answer",
  "query",
  "reason",
  "body",
  "reference",
  "content",
  "suggestedName",
]);

export function route(args: Args): { pc: string | null; args: Args } {
  const found = new Set<string>();
  const plain = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, TEXTS.has(k) ? v : unmarked(v, found)]));
  if (found.size > 1) throw new Error("These are on different computers");
  return { pc: [...found][0] ?? null, args: plain };
}

const marker = (pc: string) => {
  const one = <T extends string | null | undefined>(v: T) => (v ? markFor(pc, v) : v) as T;
  const record = (r: SessionRecord): SessionRecord => ({
    ...r,
    id: one(r.id),
    repo_path: one(r.repo_path),
    worktree_path: one(r.worktree_path),
    side_of: one(r.side_of),
    delegate_of: r.delegate_of && askerOf(pc, r.delegate_of),
    rewound_from: one(r.rewound_from),
    forked_from: one(r.forked_from),
    run_group: one(r.run_group),
    // Each computer has profiles of its own, whatever they are called
    profile: one(r.profile),
    reviewer: one(r.reviewer),
  });
  const profile = <P extends { name: string }>(p: P): P => ({ ...p, name: one(p.name) });
  const workflow = (w: WorkflowRecord): WorkflowRecord => ({
    ...w,
    id: one(w.id),
    session_id: one(w.session_id),
    // "pending:…" stands for a session that has not started
    agents: w.agents.map((a) => (a.session.startsWith("pending:") ? a : { ...a, session: one(a.session) })),
  });
  const mail = (m: PendingMail): PendingMail => ({ ...m, from: { ...m.from, id: one(m.from.id) } });
  return { one, record, workflow, mail, profile };
};
type Marker = ReturnType<typeof marker>;

/** What a linked computer's engine reported, as if its sessions were here */
export function markEvent(pc: string, e: EngineEvent): EngineEvent {
  const m = marker(pc);
  if (e.type === "session_created" || e.type === "workspace_changed") return { ...e, session: m.record(e.session) };
  if (e.type === "workflow") return { ...e, workflow: m.workflow(e.workflow) };
  if (e.type === "mail_waiting") return { ...e, session_id: m.one(e.session_id), mail: m.mail(e.mail) };
  return { ...e, session_id: m.one(e.session_id) };
}

const recordResult = (m: Marker, r: unknown) => m.record(r as SessionRecord);
const firstOfPair = (m: Marker, r: unknown) => (r as [string, unknown][]).map(([id, v]) => [m.one(id), v]);
const idAndPath = (m: Marker, r: unknown) =>
  (r as { id?: string; path?: string }[]).map((v) => ({ ...v, ...(v.id && { id: m.one(v.id) }), ...(v.path && { path: m.one(v.path) }) }));
const sessionIds = (m: Marker, r: unknown) => (r as { session_id: string }[]).map((v) => ({ ...v, session_id: m.one(v.session_id) }));

/** Where the ids and paths are in what a command returns. The others return none that the page hands back */
const RESULTS: Record<string, (m: Marker, r: unknown) => unknown> = {
  ...Object.fromEntries(
    [
      "start_session",
      "start_chat",
      "adopt_cli_session",
      "reset_context",
      "change_folder",
      "fork_session",
      "fork_session_at",
      "rewind_session",
      "open_side_chat",
      "set_reviewer",
      "hand_over",
      "trash_session",
      "restore_session",
      "arrange_session",
      "set_run_group",
      "set_pull_request",
      "combine_comparison",
    ].map((cmd) => [cmd, recordResult]),
  ),
  review_now: (m, r) => m.one(r as string | null),
  comparison_review: (m, r) => m.one(r as string | null),
  compare_verdict: (m, r) => m.one(r as string),
  list_sessions: (m, r) => (r as SessionRecord[]).map(m.record),
  list_profiles: (m, r) => (r as { name: string }[]).map(m.profile),
  usage_summary: (m, r) => (r as { profile: string }[]).map((u) => ({ ...u, profile: m.one(u.profile) })),
  workflows: (m, r) => (r as WorkflowRecord[]).map(m.workflow),
  ultra_runs: (m, r) => (r as { id: string; session_id: string }[]).map((v) => ({ ...v, id: m.one(v.id), session_id: m.one(v.session_id) })),
  request_ultra_workflow: (m, r) => m.workflow(r as WorkflowRecord),
  workflow_activity: (m, r) => Object.fromEntries(Object.entries(r as object).map(([id, v]) => [m.one(id), v])),
  scheduled_resumes: firstOfPair,
  worktree_sizes: firstOfPair,
  uncommitted_files: firstOfPair,
  empty_trash: (m, r) => {
    const out = r as { deleted: string[] };
    return { ...out, deleted: out.deleted.map(m.one) };
  },
  waiting_mail: (m, r) => (r as [string, PendingMail][]).map(([id, v]) => [m.one(id), m.mail(v)]),
  unmerged_commits: idAndPath,
  list_repos: idAndPath,
  complete_dirs: idAndPath,
  list_skills: (m, r) => (r as { path: string }[]).map((v) => ({ ...v, path: m.one(v.path) })),
  search_files: (m, r) => (r as { abs: string }[]).map((v) => ({ ...v, abs: m.one(v.abs) })),
  session_history: (m, r) => {
    const part = r as { events: { session_id: string }[] };
    return { ...part, events: sessionIds(m, part.events) };
  },
  compare_summary: (m, r) => {
    const s = r as { session_id: string; candidates: { session_id: string }[] };
    return { ...s, session_id: m.one(s.session_id), candidates: sessionIds(m, s.candidates) };
  },
};

export const markResult = (pc: string, cmd: string, result: unknown) =>
  result === null || result === undefined ? result : (RESULTS[cmd]?.(marker(pc), result) ?? result);

/** Terminals and shells are numbered by each computer: a linked one's get a number of their own here */
const running = new Map<number, { pc: string; id: number }>();
let nextRunning = -1;
const NUMBERED = ["terminal", "run"];

/** Ask a linked computer, for what carries no id or path that says so */
export async function invokeOn<T>(pc: string, cmd: string, args: Args = {}): Promise<T> {
  if (!STREAMS.has(cmd)) return markResult(pc, cmd, await call("link_invoke", { pc, cmd, args })) as T;
  const plain = Object.fromEntries(Object.entries(args).filter(([, v]) => !(v instanceof Channel)));
  const theirs = Object.values(args).find((v) => v instanceof Channel) as Channel<unknown> | undefined;
  const output = new Channel<unknown>((v) => theirs?.onmessage(cmd === "start_shell" || cmd === "start_terminal" ? v : markResult(pc, cmd, v)));
  const result = await call<unknown>("link_stream", { pc, cmd, args: plain, output });
  if (typeof result !== "number") return markResult(pc, cmd, result) as T;
  const here = nextRunning--;
  running.set(here, { pc, id: result });
  return here as T;
}

/** Attached files as the computer `pc` can read them. One that is elsewhere is sent along if it is an image */
async function carried(attachments: AttachmentWire[], pc: string | null): Promise<AttachmentWire[]> {
  return Promise.all(
    attachments.map(async (a): Promise<AttachmentWire> => {
      if (a.kind !== "file") return a;
      const at = computerOf(a.path);
      const path = plainOf(a.path);
      if (at === pc) return { ...a, path };
      const name = baseName(path);
      if (!isImagePath(path)) throw new Error(t("attach.otherComputer", { name }));
      const [, mime, data] = /^data:([^;]+);base64,(.*)$/s.exec(await invoke<string>("read_image", { path: a.path })) ?? [];
      if (!data) throw new Error(t("attach.otherComputer", { name }));
      return { kind: "image", data, mime, name };
    }),
  );
}

export async function invoke<T>(cmd: string, args: Args = {}): Promise<T> {
  for (const key of NUMBERED) {
    const there = typeof args[key] === "number" ? running.get(args[key] as number) : undefined;
    if (!there) continue;
    if (cmd.startsWith("stop_")) running.delete(args[key] as number);
    return invokeOn<T>(there.pc, cmd, { ...args, [key]: there.id });
  }
  const { pc, args: plain } = route(args);
  if (Array.isArray(args.attachments)) args = { ...args, attachments: (plain.attachments = await carried(args.attachments as AttachmentWire[], pc)) };
  if (!pc) return call<T>(cmd, args);
  if (HERE_ONLY.has(cmd)) throw new Error(t("attach.fileElsewhere"));
  return invokeOn<T>(pc, cmd, plain);
}

/** Ask each computer about its own ones of `ids`. One that does not answer is left out, unless none does */
export async function invokeEach<T>(cmd: string, ids: string[]): Promise<T[]> {
  const computers = [...new Set(ids.map(computerOf))];
  const answers = await Promise.allSettled(computers.map((pc) => ids.filter((id) => computerOf(id) === pc)).map((own) => invoke<T[]>(cmd, { ids: own })));
  const failed = answers.find((a) => a.status === "rejected");
  if (failed && answers.every((a) => a.status === "rejected")) throw failed.reason;
  return answers.flatMap((a) => (a.status === "fulfilled" ? a.value : []));
}

export const onLinkedEvent = (handler: (e: EngineEvent) => void) =>
  listen<{ pc: string; event: EngineEvent }>("link-engine", ({ payload }) => handler(markEvent(payload.pc, payload.event)));
