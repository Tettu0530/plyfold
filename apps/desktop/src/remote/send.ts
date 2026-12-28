// What a phone allowed to operate can ask of the computer
import type { FormAnswer, GitInfo, PullRequest, QuotaReport, StartBranches, SyncOutcome, WorkflowAccess, WtStatus } from "@/lib/types";

export interface Failure {
  /** answered: someone was first. unreachable: no reply came, so it may or may not have been done */
  reason: "answered" | "busy" | "stopped" | "untrusted" | "denied" | "unreachable" | "failed";
  message: string;
}

const REASONS = ["answered", "busy", "stopped", "untrusted", "failed"] as const;

/** Where a computer answers. Empty: the one this page is from */
export const urlOf = (computer: string, path: string) => (computer ? `https://${computer}${path}` : path);

/** Another computer lets this phone in by its own cookie, which the browser adds only when told to */
export const read = (computer: string, path: string, signal?: AbortSignal) =>
  fetch(urlOf(computer, path), { cache: "no-store", credentials: "include", signal });

export const write = (computer: string, path: string, body: unknown, keepalive = false) =>
  fetch(urlOf(computer, path), {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    keepalive,
  });

/** The answer when it was done, else why not */
async function ask(computer: string, path: string, body: unknown): Promise<Response | Failure> {
  let response: Response;
  try {
    response = await write(computer, path, body);
  } catch {
    return { reason: "unreachable", message: "" };
  }
  if (response.ok) return response;
  if (response.status === 401 || response.status === 403) return { reason: "denied", message: "" };
  // Tailscale answers for a computer whose Plyfold is not running
  if (response.status === 502 || response.status === 504) return { reason: "unreachable", message: "" };
  const said = (await response.json().catch(() => null)) as { reason?: string; message?: string } | null;
  return { reason: REASONS.find((r) => r === said?.reason) ?? "failed", message: said?.message ?? String(response.status) };
}

async function post(computer: string, path: string, body: unknown): Promise<Failure | null> {
  const answer = await ask(computer, path, body);
  return answer instanceof Response ? null : answer;
}

/** Photos of first messages that did not go though their session started, by session. The text is its draft */
export const unsent = new Map<string, { photos: string[] }>();

export interface NewSession {
  id: string;
  /** Null: a conversation without one */
  folder: string | null;
  profile: string;
  worktree: boolean;
  /** Where the worktree starts from, when not the usual branch */
  base: string | null;
  text: string;
  images: string[];
}

export interface Choices {
  folders: { id: string; name: string; git: boolean }[];
  profiles: { name: string; label: string; agent: string }[];
  /** The profile Settings gives new sessions; empty when it gives none */
  profile: string;
}

/** Who a message is for, when not the session's own agent */
export type Recipients = { kind: "session"; session: string } | { kind: "profiles"; profiles: { name: string; address: string }[] };

export interface Message {
  /** The same when the same message is sent again, so the computer runs it once */
  id: string;
  text: string;
  images: string[];
  /** Paths in the session's folder */
  files: string[];
  to: Recipients | null;
}

export type WorkflowAct = { act: "allow"; access: WorkflowAccess } | { act: "deny" | "stop" } | { act: "answer"; answer: string | string[] };

/** What can be done with a session from the list */
export type SessionAct = { act: "rename"; title: string } | { act: "pin"; on: boolean } | { act: "trash" | "restore" };

export interface Trashed {
  id: string;
  title: string;
  agent: string;
  folder: string | null;
  trashed_at: number;
}

export type Branches = Pick<StartBranches, "default" | "current" | "local" | "remote">;

/** A session's branch, for a phone with full access */
export interface BranchState {
  info: GitInfo;
  /** Null: it works in the folder itself, without a worktree */
  worktree: WtStatus | null;
  /** The session's own branch, which may not be the one checked out */
  branch: string | null;
  /** The branch it was started from by choice, which a merge goes into */
  started_from: string | null;
  /** Settings has the worktree deleted after a merge */
  cleans: boolean;
}

export type GitAct =
  /** `branch`: the one the person was shown, so nothing is done to another */
  | { act: "commit"; message: string; branch: string | null }
  | { act: "pull" | "push" | "sync"; branch: string }
  | { act: "fetch" | "abort" }
  | { act: "pr"; title: string }
  /** `target`: the branch the person was shown, so a merge never goes into another */
  | { act: "merge"; target: string };

/** What came of it: each act fills in its own */
export type GitDone = Partial<SyncOutcome> & { hash?: string; upstream?: string; url?: string; target?: string; cleaned?: boolean };

/** Read an answer, or fail with why there is none */
async function get<T>(computer: string, path: string, query: Record<string, string> = {}): Promise<T> {
  const answer = await read(computer, `${path}?${new URLSearchParams(query).toString()}`);
  if (answer.ok) return (await answer.json()) as T;
  const said = (await answer.json().catch(() => null)) as { message?: string } | null;
  throw new Error(said?.message ?? String(answer.status));
}

export const readTrash = (computer: string) => get<Trashed[]>(computer, "/api/trash");
/** `fetch`: after asking the repository's remote for its latest */
export const readBranches = (computer: string, folder: string, fetch: boolean) => get<Branches>(computer, "/api/branches", { folder, fetch: String(fetch) });
export const readUsage = (computer: string, profile: string) => get<QuotaReport>(computer, "/api/usage", { profile });

/** Null: the session's folder is no repository */
export const readBranch = (computer: string, session: string) => get<BranchState | null>(computer, "/api/git", { session });
export const readPullRequest = (computer: string, session: string) => get<PullRequest | null>(computer, "/api/git/pr", { session });

export async function choices(computer: string): Promise<Choices> {
  const answer = await read(computer, "/api/new");
  if (!answer.ok) throw new Error(String(answer.status));
  return (await answer.json()) as Choices;
}

export async function findFiles(computer: string, session: string, q: string): Promise<string[]> {
  const answer = await read(computer, `/api/files?${new URLSearchParams({ session, q }).toString()}`);
  return answer.ok ? ((await answer.json()) as string[]) : [];
}

export const sender = (computer: string) => ({
  start: async (session: NewSession): Promise<{ session: string; unsent: string | null } | Failure> => {
    const answer = await ask(computer, "/api/start", session);
    return answer instanceof Response ? ((await answer.json()) as { session: string; unsent: string | null }) : answer;
  },
  option: (session: string, option: string, value: string) => post(computer, "/api/option", { session, option, value }),
  prompt: (session: string, message: Message) => post(computer, "/api/prompt", { session, ...message }),
  workflow: (id: string, act: WorkflowAct) => post(computer, "/api/workflow", { id, ...act }),
  session: (session: string, act: SessionAct) => post(computer, "/api/session", { session, ...act }),
  git: async (session: string, act: GitAct): Promise<GitDone | Failure> => {
    const answer = await ask(computer, "/api/git", { session, ...act });
    return answer instanceof Response ? ((await answer.json()) as GitDone) : answer;
  },
  /** A commit message, written by the session's agent */
  commitMessage: async (session: string): Promise<{ message: string } | Failure> => {
    const answer = await ask(computer, "/api/git/message", { session });
    return answer instanceof Response ? ((await answer.json()) as { message: string }) : answer;
  },
  stop: (session: string) => post(computer, "/api/stop", { session }),
  permission: (session: string, id: string, option: string) => post(computer, "/api/permission", { session, id, option }),
  form: (session: string, id: string, answer: FormAnswer) => post(computer, "/api/form", { session, id, answer }),
});
