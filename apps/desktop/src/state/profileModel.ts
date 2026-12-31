// Changing a profile's model from where its agent could not start or answer: the CLI's own menu is out of reach there
import { api } from "@/lib/api";
import { computerOf } from "@/lib/computerMark";
import { isStopped, type ProfileSummary } from "@/lib/types";
import { saveInfoCache } from "./infoCache";
import { useStore } from "./store";
import { freshOptions } from "./store/history";

/** Agents whose model a profile can set */
export const MODEL_AGENTS = ["claude", "codex", "opencode"];

/** Whether a wrong model may be why this profile's agent does not run, and it can be changed from here */
export const canChangeModel = (profile: ProfileSummary | undefined) =>
  !!profile?.custom_provider && profile.keyed && MODEL_AGENTS.includes(profile.agent) && !computerOf(profile.name);

async function save(profile: string, model: string) {
  await api.setProfileModel(profile, model);
  // What was remembered of the agent's menu names the model that failed
  freshOptions.delete(profile);
  useStore.setState((s) => {
    const infoCache = { ...s.infoCache };
    delete infoCache[profile];
    saveInfoCache(infoCache);
    return { infoCache };
  });
}

/** For an unsent session whose agent could not start */
export async function changeDraftModel(id: string, profile: string, model: string) {
  await save(profile, model);
  const { drafts, updateDraft } = useStore.getState();
  if (drafts[id]) updateDraft(id, { choices: { ...drafts[id].choices, model: undefined }, error: undefined, agentFailed: undefined });
}

/** What the agent's own menu calls the model a profile sets */
const menuName = (agent: string, model: string) => (agent === "opencode" ? `plyfold/${model}` : agent === "claude" ? "default" : model);

/** For a session: its agent starts again with the new model. The message that failed is sent again by the person */
export async function changeSessionModel(id: string, model: string) {
  const { sessions } = useStore.getState();
  const record = sessions[id].record;
  await save(record.profile, model);
  const own = menuName(record.agent, model);
  if (isStopped(record.status)) {
    // The session has a model of its own by now, which would be put back when it opens
    await useStore.getState().setCategory(id, "model", own);
    await useStore.getState().reopen(id);
  } else {
    await useStore.getState().restartSession(id);
    await api.setByCategory(id, "model", own).catch(() => {});
  }
  useStore.setState((s) => (s.sessions[id] ? { sessions: { ...s.sessions, [id]: { ...s.sessions[id], lastError: null } } } : s));
}
