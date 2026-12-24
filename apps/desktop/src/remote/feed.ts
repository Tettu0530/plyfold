// The phone's connection to the computer: one event stream carrying the session list and the open conversation's log.
// Coming back (the phone was locked, the network changed), it asks for what follows the last event it has
import { useCallback, useEffect, useRef, useState } from "react";

import type { EventRecord, SessionStatus } from "@/lib/types";

export interface RemoteSession {
  id: string;
  title: string;
  agent: string;
  profile: string;
  status: SessionStatus;
  chat: boolean;
  branch: string | null;
  folder: string | null;
  updated_at: number;
}

export interface Waiting {
  session_id: string;
  id: string;
  kind: "permission" | "question";
  title: string;
}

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

/** Add what arrived to what the phone has. Events it already has are ignored */
export function mergeLog(log: Log | undefined, message: LogMessage): Log {
  if (message.reset || !log) return { events: message.events, upto: message.upto, cut: message.cut ?? false };
  if (message.upto <= log.upto) return log;
  return { ...log, events: [...log.events, ...message.events.filter((e) => e.id > log.upto)], upto: message.upto };
}

export type Phase = "connecting" | "unpaired" | "live" | "offline";

const RETRY_MS = 3000;

export function useFeed(session: string | null) {
  const [phase, setPhase] = useState<Phase>("connecting");
  const [sessions, setSessions] = useState<RemoteSession[] | null>(null);
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  const [logs, setLogs] = useState<Record<string, Log>>({});
  const upto = useRef(new Map<string, number>());
  const [attempt, setAttempt] = useState(0);
  const reconnect = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    const query = session ? `?session=${encodeURIComponent(session)}&after=${upto.current.get(session) ?? 0}` : "";
    const source = new EventSource(`/api/events${query}`);
    let retry: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    source.addEventListener("state", (e: MessageEvent<string>) => {
      const state = JSON.parse(e.data) as { sessions: RemoteSession[]; waiting: Waiting[] };
      setSessions(state.sessions);
      setWaiting(state.waiting);
      setPhase("live");
    });
    source.addEventListener("log", (e: MessageEvent<string>) => {
      const message = JSON.parse(e.data) as LogMessage;
      upto.current.set(message.session, message.upto);
      setLogs((all) => ({ ...all, [message.session]: mergeLog(all[message.session], message) }));
    });
    // The browser would reconnect with the address it has, asking for the same events again: connect anew instead
    source.onerror = () => {
      source.close();
      void fetch("/api/me", { cache: "no-store" })
        .then((r) => r.status === 401)
        .catch(() => false)
        .then((unpaired) => {
          if (ended) return;
          setPhase(unpaired ? "unpaired" : "offline");
          if (!unpaired) retry = setTimeout(reconnect, RETRY_MS);
        });
    };
    return () => {
      ended = true;
      clearTimeout(retry);
      source.close();
    };
  }, [session, attempt, reconnect]);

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

  return { phase, sessions, waiting, log: session ? logs[session] : undefined, reconnect };
}
