// The phone's connection to one computer: one event stream carrying the session list and the open conversation's log.
// Coming back (the phone was locked, the network changed), it asks for what follows the last event it has
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { AgentForm, ConfigOption, EventRecord, SessionStatus, WorkflowRecord } from "@/lib/types";
import { read, urlOf } from "./send";

export interface RemoteSession {
  id: string;
  title: string;
  agent: string;
  profile: string;
  /** The name the person gave the profile */
  label: string | null;
  status: SessionStatus;
  chat: boolean;
  branch: string | null;
  folder: string | null;
  /** Stands for the folder, whose path stays on the computer. Named as in SessionRecord, for state/sidebarOrder.ts */
  repo_path: string | null;
  pinned_at: number | null;
  sort_rank: number | null;
  /** The session that started it */
  delegate_of: string | null;
  updated_at: number;
  /** It is there for an Ultra Workflow. Not said by a computer with an older version */
  ultra?: boolean;
}

/** How the window's sidebar is arranged */
export interface Arrangement {
  sort: "recent" | "manual";
  chat_name: string;
  order: string[];
}

/** `cut`: too long to show whole, so it can only be refused here */
export type RemoteWorkflow = WorkflowRecord & { cut: boolean };

export interface Waiting {
  session_id: string;
  id: string;
  kind: "permission" | "question";
  title: string;
  /** The whole command that would run */
  command: string | null;
  /** Everything else the agent said it would do */
  detail: string | null;
  /** Too long to show whole, so it can only be refused here */
  cut: boolean;
  answers: { id: string; name: string; kind: string }[];
  schema: AgentForm["schema"] | null;
}

/** What this phone may do */
export type Access = "view" | "operate" | "full";
/** More than reading */
export const operates = (access: Access | undefined) => access === "operate" || access === "full";

export interface Log {
  events: EventRecord[];
  upto: number;
  /** Earlier parts of the conversation were left out */
  cut: boolean;
}

export interface LogMessage {
  session: string;
  reset: boolean;
  cut?: boolean;
  events: EventRecord[];
  upto: number;
}

/** How the open session is set. Without options while its agent is not running */
export interface Info {
  session: string;
  options: ConfigOption[];
  /** Plyfold chose the mode, and it stays */
  locked: boolean;
  commands: { name: string; description: string; hint: string | null }[];
  used: number | null;
  size: number | null;
  /** When the running turn began (ms) */
  started: number | null;
}

/** Maximum number of session logs kept in memory on the phone */
const MAX_LOGS = 6;

/** Add what arrived to what the phone has. Events it already has are ignored */
export function mergeLog(log: Log | undefined, message: LogMessage): Log {
  if (message.reset || !log) return { events: message.events, upto: message.upto, cut: message.cut ?? false };
  if (message.upto <= log.upto) return log;
  return { ...log, events: [...log.events, ...message.events.filter((e) => e.id > log.upto)], upto: message.upto };
}

/** Update a session's log and evict the oldest inactive logs above `limit`, returning evicted session ids */
export function keepLog(
  all: Record<string, Log>,
  message: LogMessage,
  activeSession: string | null,
  limit = MAX_LOGS,
): { logs: Record<string, Log>; evicted: string[] } {
  const merged = mergeLog(all[message.session], message);
  const keys = Object.keys(all);
  if (merged === all[message.session] && keys.length <= limit && keys[keys.length - 1] === message.session) {
    return { logs: all, evicted: [] };
  }
  const next: Record<string, Log> = {};
  for (const [id, log] of Object.entries(all)) {
    if (id !== message.session) next[id] = log;
  }
  next[message.session] = merged;
  const evicted: string[] = [];
  const nextKeys = Object.keys(next);
  if (nextKeys.length > limit) {
    let drop = nextKeys.length - limit;
    for (const id of nextKeys) {
      if (drop <= 0) break;
      if (id === message.session || id === activeSession) continue;
      delete next[id];
      evicted.push(id);
      drop--;
    }
  }
  return { logs: next, evicted };
}

const lastKey = (computer: string) => `plyfold.remote.last${computer && `.${computer}`}`;
const MAX_KEPT = 200;

/** The list as a computer last sent it, to have something to show while it is asked again */
interface Last {
  name: string | null;
  access: Access;
  version: string | null;
  sessions: RemoteSession[];
  arrangement: Arrangement;
}

/** What was going on then may be over: only that it is there is said of a session */
export function readLast(computer: string): Last | null {
  try {
    const last = JSON.parse(localStorage.getItem(lastKey(computer)) ?? "null") as Last | null;
    return last && { ...last, sessions: last.sessions.map((s) => ({ ...s, status: "suspended" as const })) };
  } catch {
    return null;
  }
}

function keepLast(computer: string, last: Last) {
  const sessions = [...last.sessions].sort((a, b) => b.updated_at - a.updated_at).slice(0, MAX_KEPT);
  try {
    localStorage.setItem(lastKey(computer), JSON.stringify({ ...last, sessions }));
  } catch {
    // No room: it is asked for anyway
  }
}

export const forgetLast = (computer: string) => localStorage.removeItem(lastKey(computer));

/** unapproved: paired, but nobody has let it in on the computer yet. outdated: its Plyfold and this page's cannot talk */
export type Phase = "connecting" | "unpaired" | "unapproved" | "live" | "offline" | "outdated";

/** PROTOCOL in remote.rs */
const PROTOCOL = 1;
/** A computer that is asleep does not refuse: it says nothing */
const SILENT_MS = 8000;

const RETRY_MS = 3000;
const NO_WORKFLOWS: RemoteWorkflow[] = [];

export interface FeedSummary {
  phase: Phase;
  name: string | null;
  access: Access;
  version: string | null;
  sessions: RemoteSession[] | null;
  stale: boolean;
  waiting: Waiting[];
  /** Workflows that wait for the person, of every session */
  asking: RemoteWorkflow[];
  arrangement: Arrangement;
  reconnect: () => void;
}

export type Feed = ReturnType<typeof useFeed>;

export function useFeed(computer: string, session: string | null) {
  const [phase, setPhase] = useState<Phase>("connecting");
  const [last] = useState(() => readLast(computer));
  const [sessions, setSessions] = useState<RemoteSession[] | null>(last?.sessions ?? null);
  /** They are from the last time, and nothing has come from the computer yet */
  const [stale, setStale] = useState(true);
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  const [asking, setAsking] = useState<RemoteWorkflow[]>([]);
  const [arrangement, setArrangement] = useState<Arrangement>(last?.arrangement ?? { sort: "recent", chat_name: "", order: [] });
  const [flows, setFlows] = useState<{ session: string; workflows: RemoteWorkflow[] } | null>(null);
  /** What the computer is called */
  const [name, setName] = useState<string | null>(last?.name ?? null);
  const [access, setAccess] = useState<Access>(last?.access ?? "view");
  /** Its Plyfold's version. Null: from before it was said (0.33) */
  const [version, setVersion] = useState<string | null>(last?.version ?? null);
  const latest = useRef<Last | null>(null);
  const [logs, setLogs] = useState<Record<string, Log>>({});
  const [info, setInfo] = useState<Info | null>(null);
  const upto = useRef(new Map<string, number>());
  const [attempt, setAttempt] = useState(0);
  const reconnect = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    const query = session ? `?session=${encodeURIComponent(session)}&after=${upto.current.get(session) ?? 0}` : "";
    const source = new EventSource(urlOf(computer, `/api/events${query}`), { withCredentials: true });
    let retry: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    const silent = setTimeout(() => setPhase("offline"), SILENT_MS);
    source.onopen = () => clearTimeout(silent);
    source.addEventListener("state", (e: MessageEvent<string>) => {
      const state = JSON.parse(e.data) as {
        protocol: number;
        version?: string;
        computer: string | null;
        access: "view" | "operate";
        /** Git too. Said apart, for a page from before there was a third level */
        full?: boolean;
        sessions: RemoteSession[];
        waiting: Waiting[];
        workflows: RemoteWorkflow[];
        list: Arrangement;
      };
      if (state.protocol !== PROTOCOL) {
        source.close();
        setPhase("outdated");
        return;
      }
      const access = state.full ? "full" : state.access;
      const first = !latest.current;
      latest.current = {
        name: state.computer,
        access,
        version: state.version ?? null,
        sessions: state.sessions,
        arrangement: state.list,
      };
      if (first) keepLast(computer, latest.current);
      setStale(false);
      setName(state.computer);
      setAccess(access);
      setVersion(state.version ?? null);
      setSessions(state.sessions);
      setWaiting(state.waiting);
      setAsking(state.workflows);
      setArrangement(state.list);
      setPhase("live");
    });
    source.addEventListener("info", (e: MessageEvent<string>) => setInfo(JSON.parse(e.data) as Info));
    source.addEventListener("workflows", (e: MessageEvent<string>) => setFlows(JSON.parse(e.data) as { session: string; workflows: RemoteWorkflow[] }));
    source.addEventListener("log", (e: MessageEvent<string>) => {
      const message = JSON.parse(e.data) as LogMessage;
      upto.current.set(message.session, message.upto);
      setLogs((all) => {
        const { logs: next, evicted } = keepLog(all, message, session);
        for (const id of evicted) upto.current.delete(id);
        return next;
      });
    });
    // The browser would reconnect with the address it has, asking for the same events again: connect anew instead
    source.onerror = () => {
      source.close();
      clearTimeout(silent);
      void read(computer, "/api/me")
        .then(async (r): Promise<Phase> => {
          if (r.status === 401) return "unpaired";
          return r.ok && !((await r.json()) as { approved: boolean }).approved ? "unapproved" : "offline";
        })
        .catch((): Phase => "offline")
        .then((next) => {
          if (ended) return;
          setPhase(next);
          if (next === "unpaired" || next === "unapproved") {
            // Not for whoever holds the phone any more
            latest.current = null;
            forgetLast(computer);
            setSessions(null);
            upto.current.clear();
            setLogs({});
          }
          if (next !== "unpaired") retry = setTimeout(reconnect, RETRY_MS);
        });
    };
    return () => {
      ended = true;
      clearTimeout(retry);
      clearTimeout(silent);
      source.close();
    };
  }, [computer, session, attempt, reconnect]);

  // A phone that was locked may hold a connection that is dead without knowing
  useEffect(() => {
    const back = () => {
      if (document.visibilityState === "visible") reconnect();
      else if (latest.current) keepLast(computer, latest.current);
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("online", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("online", back);
    };
  }, [computer, reconnect]);

  const summary: FeedSummary = useMemo(
    () => ({ phase, name, access, version, sessions, stale, waiting, asking, arrangement, reconnect }),
    [phase, name, access, version, sessions, stale, waiting, asking, arrangement, reconnect],
  );

  return useMemo(
    () => ({
      ...summary,
      summary,
      log: session ? logs[session] : undefined,
      info: info && info.session === session ? info : null,
      /** Those of the open session, oldest first */
      workflows: flows && flows.session === session ? flows.workflows : NO_WORKFLOWS,
    }),
    [summary, logs, info, flows, session],
  );
}

/** Sessions that cannot go on without the person */
export function attentionOf({ sessions, waiting, asking }: Pick<FeedSummary, "sessions" | "waiting" | "asking">): number {
  const asked = new Set([...waiting.map((w) => w.session_id), ...asking.map((w) => w.session_id)]);
  return (sessions ?? []).filter((s) => asked.has(s.id) || s.status === "error" || s.status === "stalled").length;
}
