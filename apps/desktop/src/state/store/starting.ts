// What happens between a session starting (or reopening) and its first prompt: the chosen model, effort and mode

import type { Category, SessionInfo, SessionRecord } from "@/lib/types";
import { api } from "@/lib/api";
import { computerOf, plainOf } from "@/lib/computerMark";
import { t } from "@/i18n";
import { profileInstruction, recipientMentions, recipientProfile, type SessionRecipient } from "@/lib/sessionAddress";
import type { Attached } from "@/lib/attachments";
import type { EffortPreferences, State } from "./types";
import { storeApi } from "./access";
import { isListed, RUNNING } from "./sessions";
import { addNotice } from "../transcript";

export const EFFORT_KEY = "plyfold.effort.v1";

export function loadEffort(): EffortPreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(EFFORT_KEY) ?? "{}") as Partial<EffortPreferences> | null;
    return { profiles: saved?.profiles ?? {}, sessions: saved?.sessions ?? {} };
  } catch {
    return { profiles: {}, sessions: {} };
  }
}

export function rememberEffort(record: SessionRecord, value: string, updateDefault: boolean) {
  storeApi.setState((state) => {
    const effort = {
      profiles: updateDefault ? { ...state.effort.profiles, [record.profile]: value } : state.effort.profiles,
      sessions: { ...state.effort.sessions, [record.id]: value },
    };
    try {
      localStorage.setItem(EFFORT_KEY, JSON.stringify(effort));
    } catch {
      // The choice is still available for this run.
    }
    return { effort };
  });
}

/** The mode ids an agent offers (the mode option's choices, or the legacy mode list) */
export function modeIds(info: Pick<SessionInfo, "config" | "modes"> | null | undefined): string[] {
  if (!info) return [];
  return info.config.find((o) => o.category === "mode")?.choices.map((c) => c.value) ?? info.modes.map((m) => m.value);
}

/**
 * What ⇧⇥ switches a session to: the agent's next mode, or the other of Ask and Auto in a conversation. Null when it has
 * no modes to choose from
 */
export function nextMode(s: Pick<State, "sessions" | "infoCache" | "approvalModes">, id: string | null | undefined): string | null {
  const view = id ? s.sessions[id] : undefined;
  if (!id || !view) return null;
  if (view.record.chat) return s.approvalModes[id] === "auto" ? "ask" : "auto";
  // One that is not running shows what is remembered for its profile
  const info = view.info ?? (RUNNING.includes(view.record.status) ? undefined : s.infoCache[view.record.profile]);
  if (!info || info.mode_locked) return null;
  const modes = modeIds(info);
  const current = view.pending.mode ?? info.config.find((o) => o.category === "mode")?.current ?? info.current_mode;
  return modes.length ? modes[(modes.indexOf(current ?? "") + 1) % modes.length] : null;
}

/** A draft shows the last model used for its profile until the user picks another one. */
export function draftModelChoice(info: SessionInfo | undefined, choices: Partial<Record<Category, string>>) {
  const model = choices.model ?? info?.config.find((o) => o.category === "model")?.current;
  return model ? { ...choices, model } : choices;
}

export async function applyStartingChoices(record: SessionRecord, choices: Partial<Record<Category, string>> = {}, softMode?: string, draftInfo?: SessionInfo) {
  const antigravity = record.agent === "antigravity-acp";
  const draftMode = draftInfo?.config.find((o) => o.category === "mode")?.current ?? draftInfo?.current_mode;
  const mode = choices.mode ?? (antigravity ? (softMode && modeIds(draftInfo).includes(softMode) ? softMode : draftMode) : undefined);
  const requested = mode == null ? choices : { ...choices, mode };
  const effort = choices.thought_level ?? storeApi.getState().effort.profiles[record.profile];
  await applyChoices(
    record.id,
    effort === undefined ? requested : { ...requested, thought_level: effort },
    record,
    choices.thought_level !== undefined,
    softMode,
  );
  if (antigravity && (choices.model || mode)) {
    const info = await api.sessionInfo(record.id).catch(() => null);
    const model = info?.config.find((o) => o.category === "model");
    if (choices.model && model?.current !== choices.model) {
      return t("store.startModelFailed", { model: model?.choices.find((c) => c.value === choices.model)?.name ?? choices.model });
    }
    const modeOption = info?.config.find((o) => o.category === "mode");
    if (mode && (modeOption?.current ?? info?.current_mode) !== mode) {
      const label = modeOption?.choices.find((c) => c.value === mode)?.name ?? info?.modes.find((c) => c.value === mode)?.name ?? mode;
      return t("store.startModeFailed", { mode: label });
    }
  }
  return null;
}

/** The prompts that carry out a message addressed with @: one for each session, then one for all the profiles. Throws */
export async function handoffPrompts(from: string, recipients: readonly SessionRecipient[], text: string, body?: string): Promise<string[]> {
  const { sessions } = storeApi.getState();
  const rest = body ?? text.slice(recipientMentions(text, recipients)?.leadEnd ?? 0).trim();
  const peers = recipients.filter((r) => recipientProfile(r) === null);
  if (peers.some((r) => r.id === from || !sessions[r.id] || !isListed(sessions[r.id]))) throw t("composer.sessionRecipientUnavailable");
  const prompts = peers.map((r) => api.prepareSessionMessage(from, r.id, rest));
  const profiles = recipients.flatMap((r) => {
    const name = recipientProfile(r);
    if (name === null) return [];
    const pc = computerOf(name);
    // One on the session's own computer is named as that computer knows it
    if (pc === computerOf(from)) return [{ name, address: r.address }];
    // Another computer's: only a session of this one can hand work there
    if (computerOf(from) || !pc) throw t("composer.profileRecipientUnavailable");
    return [{ name: plainOf(name), address: r.address, computer: pc }];
  });
  if (profiles.length) prompts.push(api.prepareProfileTask(from, profiles, profileInstruction(text, recipients, rest)));
  return Promise.all(prompts);
}

export async function sendStartingPrompt(id: string, text: string, attachments: Attached[], choiceError: string | null, ownTurn?: boolean) {
  const store = storeApi.getState();
  const hasPrompt = !!text.trim() || attachments.length > 0;
  if (!choiceError) {
    if (hasPrompt) await store.sendPrompt(id, text, attachments);
    return;
  }
  // Keep the live session and its unsent input so the user can correct the choice.
  storeApi.setState((s) => {
    const view = s.sessions[id];
    return view
      ? { sessions: { ...s.sessions, [id]: { ...view, startingPrompt: undefined, transcript: addNotice(view.transcript, choiceError, "warning") } } }
      : s;
  });
  if (hasPrompt) store.enqueue(id, text, attachments, ownTurn);
}

export async function reopenWithChoices(id: string) {
  storeApi.setState((s) => (s.sessions[id] ? { sessions: { ...s.sessions, [id]: { ...s.sessions[id], reopening: true } } } : s));
  try {
    await api.reopenSession(id);
    const s = storeApi.getState();
    const view = s.sessions[id];
    const pending = view?.pending ?? {};
    const savedModel = view?.record.model ?? undefined;
    const savedEffort = view?.record.effort ?? s.effort.sessions[id];
    const choices: Partial<Record<Category, string>> = {
      ...(savedModel ? { model: savedModel } : {}),
      ...(savedEffort !== undefined && savedEffort !== null ? { thought_level: savedEffort } : {}),
      ...pending,
    };
    await applyChoices(id, choices);
    storeApi.setState((state) => (state.sessions[id] ? { sessions: { ...state.sessions, [id]: { ...state.sessions[id], pending: {} } } } : state));
  } finally {
    storeApi.setState((s) => (s.sessions[id] ? { sessions: { ...s.sessions, [id]: { ...s.sessions[id], reopening: false } } } : s));
  }
}

/** Right after start, apply the preselected model / effort / mode (skipped if unchanged) */
async function applyChoices(id: string, choices: Partial<Record<Category, string>>, record?: SessionRecord, updateEffortDefault = false, softMode?: string) {
  const { thought_level: effort, mode, ...otherChoices } = choices;
  const wanted = Object.entries(otherChoices).filter(([, value]) => value !== undefined) as [Category, string][];
  if (effort !== undefined) wanted.push(["thought_level", effort]);
  let info = wanted.length > 0 || mode !== undefined || softMode ? await api.sessionInfo(id) : null;
  // The mode from Settings, only if the agent has it and none was chosen on the draft
  const startMode = mode ?? (softMode && modeIds(info).includes(softMode) ? softMode : undefined);
  if (startMode !== undefined) wanted.push(["mode", startMode]);
  if (wanted.length === 0) return;
  for (const [cat, value] of wanted) {
    const opt = info?.config.find((o) => o.category === cat);
    const cur = cat === "mode" ? (opt?.current ?? info?.current_mode) : opt?.current;
    if (cat === "thought_level" && !opt?.choices.some((choice) => choice.value === value) && cur !== value) continue;
    try {
      if (cur !== value) {
        await api.setByCategory(id, cat, value);
        // Model and effort changes can update the options needed by the next choice.
        if ((cat === "model" && (effort !== undefined || startMode !== undefined)) || (cat === "thought_level" && startMode !== undefined))
          info = await api.sessionInfo(id);
      }
      if (cat === "thought_level" && record) rememberEffort(record, value, updateEffortDefault);
    } catch {
      // If the options changed, start with the agent's defaults.
    }
  }
}
