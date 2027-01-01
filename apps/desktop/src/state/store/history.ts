// Reading a session into the store: its conversation (saved pages, or the log), its agent's details and approval mode

import { type HistoryCursor, isStopped, type SessionInfo, type SlashCommand } from "@/lib/types";
import { api } from "@/lib/api";
import { commandsFromHistory } from "@/lib/commands";
import { type InfoCache, sameSnapshot, saveInfoCache, snapshot } from "../infoCache";
import { pageReader, type Restored, toPages, TRANSCRIPT_FORMAT } from "../transcriptPages";
import { historyReader, reconcilePendingForms } from "../transcript";
import { storeApi } from "./access";
import { evictInactiveTranscripts, touchLoadedSession } from "./eviction";
import type { SessionView, State } from "./types";
import { subagentPaneOf } from "../paneIds";
import { fresherLiveTurn, keepUnchanged, updateLiveTurn } from "./reduce";

/** Profiles whose remembered options came from the agent during this run of the app */
export const freshOptions = new Set<string>();

export function maybeUpdateInfoCache(infoCache: InfoCache, profile: string, info: SessionInfo): InfoCache | null {
  if (info.config.length === 0) return null;
  freshOptions.add(profile);
  const snap = snapshot(info);
  if (sameSnapshot(infoCache[profile], snap)) return null;
  const next = { ...infoCache, [profile]: snap };
  saveInfoCache(next);
  return next;
}

/** For a stopped session, load the conversation from the log, and fetch config options if missing */
const sessionLoads = new Map<string, Promise<void>>();

/**
 * A session's transcript: the one saved when it was last built, while the log has not grown since; otherwise built
 * from the log, and saved for next time when the session is not running (a running one would add to the log at once)
 */
export async function restoreTranscript(id: string, whole = false): Promise<Restored> {
  const saved = whole ? null : await savedTranscript(id);
  if (saved) return saved;
  // Part by part, each let go of once read: a long session's log is more than the window can hold
  const reader = historyReader();
  let commands: SlashCommand[] = [];
  let upto: number;
  let from: HistoryCursor | null = null;
  do {
    const part: Awaited<ReturnType<typeof api.sessionHistory>> = await api.sessionHistory(id, from, whole);
    reader.add(part.events);
    commands = commandsFromHistory(part.events) ?? commands;
    upto = part.upto;
    from = part.next;
  } while (from);
  const restored = { ...reader.finish(), commands };
  const status = storeApi.getState().sessions[id]?.record.status;
  if (!whole && upto > 0 && isStopped(status)) {
    void api.saveTranscriptPages(id, TRANSCRIPT_FORMAT, upto, toPages(restored)).catch(() => {});
  }
  return restored;
}

async function savedTranscript(id: string): Promise<Restored | null> {
  try {
    const reader = pageReader();
    let from: number | null = 0;
    let ok = true;
    while (from !== null) {
      const chunk = await api.transcriptPages(id, TRANSCRIPT_FORMAT, from);
      if (!chunk || !reader.add(chunk.pages)) {
        ok = false;
        break;
      }
      from = chunk.next;
    }
    return ok ? reader.finish() : null;
  } catch {
    // An unreadable save is built again from the log
    return null;
  }
}

/** Build a session's transcript again from its log: from where its context was last reset, or `whole` */
export async function reloadTranscript(id: string, whole: boolean) {
  await sessionLoads.get(id)?.catch(() => {});
  const cur = storeApi.getState().sessions[id];
  if (!cur) return;
  const restored = await restoreTranscript(id, whole);
  storeApi.setState((s) => {
    const v = s.sessions[id];
    return v ? { sessions: { ...s.sessions, [id]: { ...v, transcript: restored.transcript, historyLoaded: true, whole } } } : s;
  });
}

function setHistoryError(id: string, error: string | null) {
  storeApi.setState((s) => {
    const v = s.sessions[id];
    return v && (v.historyError ?? null) !== error ? { sessions: { ...s.sessions, [id]: { ...v, historyError: error } } } : s;
  });
}

export function loadSession(id: string): Promise<void> {
  const pending = sessionLoads.get(id);
  if (pending) return pending;
  setHistoryError(id, null);
  const load = readSession(id).finally(() => sessionLoads.delete(id));
  sessionLoads.set(id, load);
  return load;
}

async function readSession(id: string) {
  const v = storeApi.getState().sessions[id];
  if (!v) return;
  touchLoadedSession(id);
  // The log, the agent's details and the approval mode are read at the same time: each fills in its own part
  const history = readHistory(id, v).catch((e: unknown) => {
    setHistoryError(id, String(e));
    throw e;
  });
  await Promise.all([history, readInfo(id, v), readApprovalMode(id, v)]);
}

async function readHistory(id: string, v: SessionView) {
  if (!v.historyLoaded) {
    const restored = await restoreTranscript(id, !!v.whole);
    const commands = restored.commands;
    storeApi.setState((st) => {
      if (!st.sessions[id]) return st;
      let transcript = restored.transcript;
      // Live updates can arrive while the log is loading. Keep the latest state of those tasks.
      const live = st.sessions[id].transcript;
      const liveIds = new Set(live.backgroundTasks.map((task) => task.id));
      transcript.backgroundTasks = [...transcript.backgroundTasks.filter((task) => !liveIds.has(task.id)), ...live.backgroundTasks];
      const liveResults = new Map(live.items.filter((item) => item.kind === "background_result").map((item) => [item.taskId, item]));
      if (liveResults.size) {
        transcript.items = transcript.items.map((item) => {
          if (item.kind !== "background_result") return item;
          const result = liveResults.get(item.taskId);
          liveResults.delete(item.taskId);
          return result ?? item;
        });
        transcript.items.push(...liveResults.values());
      }
      transcript = reconcilePendingForms(transcript, st.sessions[id].forms);
      const sessions = { ...st.sessions, [id]: { ...st.sessions[id], transcript, historyLoaded: true, historyError: null, commands } };
      let subagents = st.subagents;
      let subagentsByParent = st.subagentsByParent;
      if (restored.subagents.length) {
        const nextSubagents = { ...st.subagents };
        const existingIds = st.subagentsByParent[id] ?? [];
        const mergedIds = [...existingIds];
        for (const sub of restored.subagents) {
          const paneId = subagentPaneOf(id, sub.info.id);
          const liveSub = nextSubagents[paneId];
          if (liveSub) {
            nextSubagents[paneId] = {
              ...liveSub,
              info: {
                ...sub.info,
                ...liveSub.info,
                title: liveSub.info.title ?? sub.info.title,
                description: liveSub.info.description ?? sub.info.description,
                model: liveSub.info.model ?? sub.info.model,
                mode: liveSub.info.mode ?? sub.info.mode,
              },
              transcript: liveSub.transcript.items.length >= sub.transcript.items.length ? liveSub.transcript : sub.transcript,
            };
          } else {
            nextSubagents[paneId] = {
              paneId,
              parentId: id,
              info: sub.info,
              transcript: sub.transcript,
              permissions: [],
            };
          }
          if (!mergedIds.includes(paneId)) mergedIds.push(paneId);
        }
        subagents = nextSubagents;
        subagentsByParent = { ...st.subagentsByParent, [id]: mergedIds };
      }
      const patch: Partial<State> = { sessions };
      if (subagents !== st.subagents) patch.subagents = subagents;
      if (subagentsByParent !== st.subagentsByParent) patch.subagentsByParent = subagentsByParent;
      // New sessions with this profile can offer the same commands (when the profile's options are already remembered)
      const profile = st.sessions[id].record.profile;
      const known = st.infoCache[profile];
      if (!commands.length || !known || known.commands?.length) return patch;
      const infoCache = { ...st.infoCache, [profile]: { ...known, commands } };
      saveInfoCache(infoCache);
      return { ...patch, infoCache };
    });
    evictInactiveTranscripts();
  }
}

async function readInfo(id: string, v: SessionView) {
  if (v.info === null) {
    const info = await api.sessionInfo(id);
    if (info) {
      storeApi.setState((st) => {
        const cur = st.sessions[id];
        if (!cur) return st;
        const sessions = { ...st.sessions, [id]: { ...cur, info: keepUnchanged(cur.info, info) } };
        const liveTurns = updateLiveTurn(st.liveTurns, id, fresherLiveTurn(st.liveTurns[id], info.live ?? null));
        const infoCache = maybeUpdateInfoCache(st.infoCache, cur.record.profile, info);
        return { sessions, liveTurns, ...(infoCache ? { infoCache } : {}) };
      });
    }
  }
}

async function readApprovalMode(id: string, v: SessionView) {
  if (v.record.chat || (v.record.side_of && !v.record.review)) {
    const mode = await api.getApprovalMode(id).catch(() => null);
    if (mode) storeApi.setState((st) => (st.sessions[id] ? { approvalModes: { ...st.approvalModes, [id]: mode } } : st));
  }
}
