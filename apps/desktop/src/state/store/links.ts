// The person's other computers and their sessions, which are shown beside this one's (lib/ipc.ts sends what concerns
// them there). The list last seen is kept, so their rows and tabs are there before the computer answers, or while it sleeps

import { listen } from "@tauri-apps/api/event";
import { useMemo } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

import { api } from "@/lib/api";
import { t, useT } from "@/i18n";
import { notify } from "@/lib/notify";
import { computerOf } from "@/lib/computerMark";
import { useStore } from "../store";
import type { LinkedComputer, LinkState, ProfileSummary, ProfileUsage, SessionRecord, WaitingDevice } from "@/lib/types";
import { storeApi } from "./access";
import { loadSession } from "./history";
import { forgetSessions } from "./removal";
import { isListedRecord, newView } from "./sessions";
import { visibleSessions } from "./tabs";
import type { SessionView, State } from "./types";
import { emptyTranscript } from "../transcript";

const REMEMBERED_KEY = "plyfold.linkedSessions";

/** The other computer approved this one, or refused it */
export interface LinkOutcome {
  id: string;
  name: string;
  linked: boolean;
  at: number;
}

interface Links {
  computers: LinkedComputer[];
  connected: Record<string, boolean>;
  /** Why a computer that does not answer does not */
  states: Record<string, LinkState>;
  /** Their profiles, named with the computer's mark */
  profiles: Record<string, ProfileSummary[]>;
  usage: Record<string, ProfileUsage[]>;
  /** Devices that wait for approval on this computer */
  waiting: WaitingDevice[];
  /** What became of the computers added here, until it is seen */
  outcomes: LinkOutcome[];
}

export const useLinks = create<Links>(() => ({ computers: [], connected: {}, states: {}, profiles: {}, usage: {}, waiting: [], outcomes: [] }));

/** `away`: it does not answer. `version`: the two are not the same */
export type LinkStanding = "connected" | "waiting" | "version" | "away";

/** How the link with a computer is, and that in words */
export function useLinkStanding(pc: string | undefined): { at: LinkStanding; text: string } {
  const t = useT();
  const connected = useLinks((l) => !!pc && !!l.connected[pc]);
  const state = useLinks((l) => (pc ? l.states[pc] : undefined));
  if (connected) return { at: "connected", text: t("remote.pcConnected") };
  if (state === "waiting") return { at: "waiting", text: t("remote.pcWaitingThere") };
  if (typeof state === "object")
    return { at: "version", text: t(state.version.update_here ? "remote.pcUpdateHere" : "remote.pcUpdateThere", { version: state.version.theirs || "—" }) };
  return { at: "away", text: t("remote.pcNotConnected") };
}

/** What a device is called: a computer goes by the name it has in the sidebar */
export const useDeviceName = (d: { id: string; name: string }) => useLinks((l) => l.computers.find((c) => c.device === d.id)?.name ?? d.name);

const NONE: ProfileSummary[] = [];

/** The profiles on the computer that `of` (a session, a path, a profile) is on */
export function useProfilesOf(of: string | null | undefined): ProfileSummary[] {
  const pc = computerOf(of);
  const here = useStore((s) => s.profiles);
  const there = useLinks((l) => (pc ? (l.profiles[pc] ?? NONE) : NONE));
  return pc ? there : here;
}

/** The profiles a session at `of` can be asked to give work to: those on its own computer and, from this one, those on
 * the linked computers that answer */
export function useProfilesToAsk(of: string | null | undefined): ProfileSummary[] {
  const own = useProfilesOf(of);
  const { computers, connected, profiles } = useLinks(useShallow((l) => ({ computers: l.computers, connected: l.connected, profiles: l.profiles })));
  const here = computerOf(of) === null;
  return useMemo(
    () => (here && computers.length ? [...own, ...computers.flatMap((c) => (connected[c.id] ? (profiles[c.id] ?? NONE) : NONE))] : own),
    [own, here, computers, connected, profiles],
  );
}

export const profilesOn = (pc: string | null): ProfileSummary[] => (pc ? (useLinks.getState().profiles[pc] ?? NONE) : storeApi.getState().profiles);

/** How much a linked computer's profiles were used lately, for the new session screen */
export async function loadUsageOn(pc: string) {
  const usage = await api.usageOn(pc, 30);
  useLinks.setState((l) => ({ usage: { ...l.usage, [pc]: usage } }));
}

const parse = (): SessionRecord[] => {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(REMEMBERED_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((r): r is SessionRecord => typeof r?.id === "string" && computerOf(r.id) !== null) : [];
  } catch {
    return [];
  }
};

/** The sessions of linked computers as last seen. Nobody knows what they do now, so none is shown working */
export async function rememberedSessions(): Promise<SessionRecord[]> {
  const computers = await api.linkList().catch(() => []);
  useLinks.setState({ computers });
  const known = new Set(computers.filter((c) => !c.pending).map((c) => c.id));
  return parse()
    .filter((r) => known.has(computerOf(r.id)!))
    .map((r) => ({ ...r, status: "suspended" }));
}

function remember() {
  const records = Object.values(storeApi.getState().records).filter((r) => computerOf(r.id) && isListedRecord(r));
  try {
    localStorage.setItem(REMEMBERED_KEY, JSON.stringify(records));
  } catch {
    // They come back when the computer answers
  }
}

/** Put a computer's sessions as they are now in place of what was known: events were missed while it was gone */
export function withSessionsOf(s: Pick<State, "sessions">, pc: string, records: readonly SessionRecord[]) {
  const now = new Set(records.map((r) => r.id));
  const gone = Object.keys(s.sessions).filter((id) => computerOf(id) === pc && !now.has(id));
  const sessions: Record<string, SessionView> = { ...s.sessions };
  for (const record of records) {
    const before = sessions[record.id];
    sessions[record.id] = before
      ? { ...before, record, info: null, permissions: [], forms: [], transcript: emptyTranscript(), historyLoaded: false, historyError: null }
      : newView(record);
  }
  return { sessions, gone };
}

const reading = new Set<string>();

async function refresh(pc: string) {
  if (reading.has(pc)) return;
  reading.add(pc);
  try {
    const [records, resumes, waiting, profiles] = await Promise.all([api.sessionsOn(pc), api.resumesOn(pc), api.mailOn(pc), api.profilesOn(pc)]);
    const { sessions, gone } = withSessionsOf(storeApi.getState(), pc, records);
    storeApi.setState((s) => {
      const mail = Object.fromEntries(Object.entries(s.mail).filter(([id]) => computerOf(id) !== pc));
      for (const [session, item] of waiting) (mail[session] ??= []).push(item);
      const kept = Object.fromEntries(Object.entries(s.resumes).filter(([id]) => computerOf(id) !== pc));
      return { sessions, mail, resumes: { ...kept, ...Object.fromEntries(resumes) } };
    });
    forgetSessions(gone);
    void storeApi.getState().loadUltraRuns(pc);
    useLinks.setState((l) => ({ connected: { ...l.connected, [pc]: true }, profiles: { ...l.profiles, [pc]: profiles } }));
    remember();
    for (const id of visibleSessions(storeApi.getState()))
      if (id && computerOf(id) === pc && storeApi.getState().sessions[id]) void loadSession(id).catch(console.error);
  } finally {
    reading.delete(pc);
  }
}

/** Computers added here that nobody there has answered yet */
const asked = new Map<string, string>();

export const linkAsked = (c: LinkedComputer) => void asked.set(c.id, c.name);
/** Given up here: no answer is expected any more */
export function linkDropped(device: string) {
  const c = useLinks.getState().computers.find((c) => c.device === device);
  if (c) asked.delete(c.id);
}
export const linkOutcomeSeen = (id: string) => useLinks.setState((l) => ({ outcomes: l.outcomes.filter((o) => o.id !== id) }));

function answered(id: string, linked: boolean) {
  const name = asked.get(id);
  if (name === undefined) return;
  asked.delete(id);
  useLinks.setState((l) => ({ outcomes: [...l.outcomes, { id, name, linked, at: Date.now() }] }));
  notify({ title: t(linked ? "remote.pcDone" : "remote.pcRefusedThere", { name }), body: t("remote.enable"), quiet: linked });
}

/** Read who waits for approval here, and tell of those that are new */
async function readWaiting() {
  const waiting = await api.remoteWaiting();
  const before = new Set(useLinks.getState().waiting.map((d) => d.id));
  useLinks.setState({ waiting });
  for (const d of waiting)
    if (!before.has(d.id)) notify({ title: t(d.computer ? "remote.pcAsks" : "remote.phoneAsks", { name: d.name }), body: t("remote.answerInPlyfold") });
}

export async function answerDevice(d: WaitingDevice, approve: boolean) {
  await (approve ? api.remoteSetAccess(d.id, d.computer ? "full" : "view") : api.remoteUnpair(d.id));
  await reloadLinks();
}

export async function renameDevice(id: string, name: string) {
  await api.remoteRename(id, name);
  await reloadLinks();
}

async function lost(pc: string) {
  useLinks.setState((l) => ({ connected: { ...l.connected, [pc]: false } }));
  const state = await api.linkState(pc).catch(() => null);
  if (state) useLinks.setState((l) => ({ states: { ...l.states, [pc]: state } }));
}

/** Read the list again after one was added, approved or removed */
export async function reloadLinks() {
  const computers = await api.linkList();
  useLinks.setState({ computers });
  const known = new Set(computers.map((c) => c.id));
  for (const id of [...asked.keys()]) if (!known.has(id)) answered(id, false);
  forgetSessions(
    Object.keys(storeApi.getState().sessions).filter((id) => {
      const pc = computerOf(id);
      return pc !== null && !known.has(pc);
    }),
  );
  remember();
}

let following = false;

export async function followLinks() {
  if (following) return;
  following = true;
  await Promise.all([
    listen<{ pc: string; connected: boolean }>("link", ({ payload }) => {
      if (payload.connected) answered(payload.pc, true);
      void (payload.connected ? refresh(payload.pc).catch(console.error) : lost(payload.pc));
    }),
    listen("links", () => void reloadLinks().catch(console.error)),
    listen("devices", () => void readWaiting().catch(console.error)),
    // A phone committed, pushed or merged here
    listen("git", () => useStore.getState().bumpDiff()),
  ]);
  void readWaiting().catch(console.error);
  await api.linkFollow();
}
