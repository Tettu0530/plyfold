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
export type Access = "view" | "operate";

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

/** Add what arrived to what the phone has. Events it already has are ignored */
export function mergeLog(log: Log | undefined, message: LogMessage): Log {
  if (message.reset || !log) return { events: message.events, upto: message.upto, cut: message.cut ?? false };
  if (message.upto <= log.upto) return log;
  return { ...log, events: [...log.events, ...message.events.filter((e) => e.id > log.upto)], upto: message.upto };
}

/** unapproved: paired, but nobody has let it in on the computer yet. outdated: its Plyfold and this page's cannot talk */
export type Phase = "connecting" | "unpaired" | "unapproved" | "live" | "offline" | "outdated";

/** PROTOCOL in remote.rs */
const PROTOCOL = 1;
/** A computer that is asleep does not refuse: it says nothing */
const SILENT_MS = 8000;

const RETRY_MS = 3000;
const NO_WORKFLOWS: RemoteWorkflow[] = [];

export type Feed = ReturnType<typeof useFeed>;

export function useFeed(computer: string, session: string | null) {
  const [phase, setPhase] = useState<Phase>("connecting");
  const [sessions, setSessions] = useState<RemoteSession[] | null>(null);
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  const [asking, setAsking] = useState<RemoteWorkflow[]>([]);
  const [arrangement, setArrangement] = useState<Arrangement>({ sort: "recent", chat_name: "", order: [] });
  const [flows, setFlows] = useState<{ session: string; workflows: RemoteWorkflow[] } | null>(null);
  /** What the computer is called */
  const [name, setName] = useState<string | null>(null);
  const [access, setAccess] = useState<Access>("view");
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
        computer: string | null;
        access: Access;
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
      setName(state.computer);
      setAccess(state.access);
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
      setLogs((all) => ({ ...all, [message.session]: mergeLog(all[message.session], message) }));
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
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("online", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("online", back);
    };
  }, [reconnect]);

  return useMemo(
    () => ({
      phase,
      name,
      access,
      sessions,
      waiting,
      /** Workflows that wait for the person, of every session */
      asking,
      arrangement,
      log: session ? logs[session] : undefined,
      info: info && info.session === session ? info : null,
      /** Those of the open session, oldest first */
      workflows: flows && flows.session === session ? flows.workflows : NO_WORKFLOWS,
      reconnect,
    }),
    [phase, name, access, sessions, waiting, asking, arrangement, logs, info, flows, session, reconnect],
  );
}

/** Sessions that cannot go on without the person */
export function attentionOf({ sessions, waiting, asking }: Pick<Feed, "sessions" | "waiting" | "asking">): number {
  const asked = new Set([...waiting.map((w) => w.session_id), ...asking.map((w) => w.session_id)]);
  return (sessions ?? []).filter((s) => asked.has(s.id) || s.status === "error" || s.status === "stalled").length;
}
