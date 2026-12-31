// New sessions: the drafts they are set up in, and starting them (one, or several to compare)

import type { ProfileSummary, SessionRecord } from "@/lib/types";
import { t } from "@/i18n";
import { api } from "@/lib/api";
import { profileInstruction, recipientMentions, recipientProfile, type SessionRecipient } from "@/lib/sessionAddress";
import { ultraTitleOf } from "@/lib/ultraTitle";
import { computerOf, markFor, plainOf } from "@/lib/computerMark";
import type { Draft, GetState, SetState, State } from "./types";
import { storeApi } from "./access";
import { withoutLeaving } from "./settings";
import { computerForNew } from "../shownComputer";
import { profilesOn } from "./links";
import { addNotice, promptItem, type TranscriptItem } from "../transcript";
import { isListed, isListedRecord, newView } from "./sessions";
import { dropComposerDrafts, saveComposerDraft } from "../composerDrafts";
import { forgetGithubStart } from "../githubStart";
import { openTabs, swapTab } from "./tabs";
import { paneOf, placeTab, tabsAt } from "../paneTabs";
import { besideInViews } from "../viewTabs";
import { applyStartingChoices, draftModelChoice, handoffPrompts, sendStartingPrompt } from "./starting";
import { isDraft, ultraPaneOf } from "../paneIds";
import { indexWorkflows, mergeWorkflow } from "./reduce";
import { withRun } from "./ultraRuns";
import { shownTabs } from "../sessionLayouts";
import { loadSession } from "./history";
import { askTrust, mayUse } from "../repoTrust";

const LAST_REPO_KEY = "plyfold.lastRepo";

/** What was used last is kept for each computer apart */
const keyOn = (key: string, pc: string | null) => (pc ? `${key}:${pc}` : key);

function readLast(key: string, pc: string | null): string | null {
  try {
    return localStorage.getItem(keyOn(key, pc));
  } catch {
    return null;
  }
}

/** The folder a new session on this computer (null) or a linked one starts with */
function lastRepo(pc: string | null): string {
  const last = readLast(LAST_REPO_KEY, pc);
  if (last || !pc) return last ?? "~/projects";
  const used = Object.values(storeApi.getState().records)
    .filter((r) => r.repo_path && computerOf(r.id) === pc && isListedRecord(r))
    .sort((a, b) => b.updated_at - a.updated_at)[0]?.repo_path;
  return used ?? markFor(pc, "~/projects");
}

const LAST_PROFILE_KEY = "plyfold.lastProfile";

/**
 * Profile a new session starts with: the one chosen in Settings, else the one used last, else the first profile with
 * its own name (falling back to any profile)
 */
export function defaultProfile(profiles: ProfileSummary[], setting: string | undefined, last = readLast(LAST_PROFILE_KEY, null)): string | null {
  const has = (n: string | null | undefined) => !!n && profiles.some((p) => p.name === n);
  if (has(setting)) return setting!;
  if (has(last)) return last;
  return (profiles.find((p) => plainOf(p.name) !== p.agent) ?? profiles[0])?.name ?? null;
}

/** Where and as whom a draft starts on a computer (null: this one) */
function startOn(pc: string | null): Pick<Draft, "profile" | "repo"> {
  const { profiles, settings } = storeApi.getState();
  return {
    profile: pc ? defaultProfile(profilesOn(pc), undefined, readLast(LAST_PROFILE_KEY, pc)) : defaultProfile(profiles, settings.default_profile),
    repo: lastRepo(pc),
  };
}

/** The computer an unsent session is set to start on */
const draftOn = (d: Draft | undefined) => computerOf(d?.profile) ?? computerOf(d?.repo);

/** The session's screen is its own again: the Ultra Workflow it was started for has its tab, or could not be asked for */
function withoutStartingUltra(s: State, session: string): Pick<State, "sessions"> {
  const view = s.sessions[session];
  return { sessions: view ? { ...s.sessions, [session]: { ...view, startingUltra: undefined } } : s.sessions };
}

export const draftActions = (set: SetState, get: GetState) =>
  ({
    drafts: {},

    startCompare: async (id, prompt, attachments = []) => {
      const { drafts, infoCache } = get();
      const d = drafts[id];
      const picks = d?.compare ?? [];
      if (!d || d.busy || d.chat || picks.length < 2) return;
      const startingPrompt =
        prompt.trim() || attachments.length
          ? promptItem(
              prompt,
              attachments.map((file) => file.preview),
              Date.now(),
            )
          : undefined;
      get().updateDraft(id, { busy: true, error: null, agentFailed: undefined, startingPrompt });
      try {
        if (!mayUse(d.repo) && !(await askTrust(d.repo))) {
          get().updateDraft(id, { busy: false, startingPrompt: undefined });
          return;
        }
        try {
          localStorage.setItem(keyOn(LAST_REPO_KEY, computerOf(d.repo)), d.repo);
        } catch {
          // Continue even if saving fails
        }
        const title = prompt.trim().split("\n")[0].slice(0, 40) || t("store.newSessionTitle");
        const group = crypto.randomUUID();
        // Started together; each gets its own worktree, port and setup run. Each one's pane opens as soon as that session
        // exists (the agent is still starting then), not after the slowest has started: the first takes the draft's place and
        // the others open to its right
        const placed: string[] = [];
        const place = (rec: SessionRecord) => {
          set((s) => {
            const sessions = { ...s.sessions };
            const view = sessions[rec.id] ?? { ...newView(rec), historyLoaded: true };
            sessions[rec.id] = { ...view, record: rec, startingPrompt };
            if (placed.length > 0) return { sessions };
            const drafts = { ...s.drafts };
            delete drafts[id];
            dropComposerDrafts([id]);
            forgetGithubStart(id);
            return { sessions, drafts, ...swapTab(s, id, rec.id) };
          });
          if (placed.length > 0) {
            const last = placed[placed.length - 1];
            const slot = paneOf(get(), last);
            if (slot !== undefined) withoutLeaving(set, get, () => get().splitPane(slot, "right", rec.id, `session:${rec.id}`));
            else {
              // The user went on to another view: the candidates still gather in theirs
              const viewTabs = besideInViews(get().viewTabs, last, rec.id);
              if (viewTabs) set({ viewTabs });
            }
          }
          placed.push(rec.id);
        };
        const runs = await Promise.allSettled(
          picks.map(async (profile) => {
            const started = await api.startSession({ profile, repo: d.repo, title, worktree: true, branch: { base: d.base, hint: prompt } });
            const rec = await api.setRunGroup(started.id, group);
            place(rec);
            // The profile's own model, effort and mode go in before the prompt does
            const choices = draftModelChoice(infoCache[profile], d.compareChoices?.[profile] ?? {});
            const choiceError = await applyStartingChoices(rec, choices, get().settings.default_mode, infoCache[profile]).catch((error) => {
              set((s) => {
                const view = s.sessions[rec.id];
                return view ? { sessions: { ...s.sessions, [rec.id]: { ...view, startingPrompt: undefined } } } : s;
              });
              throw error;
            });
            void sendStartingPrompt(rec.id, prompt, attachments, choiceError);
            return rec;
          }),
        );
        const failed = runs.find((r): r is PromiseRejectedResult => r.status === "rejected");
        if (placed.length === 0) throw failed?.reason ?? new Error("no session started");
        // One that could not start is told in the first one's pane; the others run
        if (failed)
          set((s) => {
            const v = s.sessions[placed[0]];
            return v ? { sessions: { ...s.sessions, [placed[0]]: { ...v, lastError: t("store.compareStartFailed", { error: String(failed.reason) }) } } } : s;
          });
      } catch (e) {
        get().updateDraft(id, { busy: false, error: String(e), startingPrompt: undefined });
      }
    },

    newDraft: (initialPrompt, slot, fresh, pc = computerForNew()) => {
      const prompt = typeof initialPrompt === "string" ? initialPrompt : "";
      // An empty pane beside others was split off to be filled
      if (slot === undefined && !get().panes[get().focusedPane] && openTabs(get()).length > 0) slot = get().focusedPane;
      if (slot === undefined && !fresh && !openTabs(get()).some((id) => isDraft(id) && !get().drafts[id]?.busy)) {
        // One with something typed, whose view was closed
        const everywhere = new Set(get().viewTabs.flatMap((v) => (v.view ? shownTabs(v.view) : openTabs(get()))));
        const kept = Object.keys(get().drafts).find((id) => !everywhere.has(id) && !get().drafts[id].busy && draftOn(get().drafts[id]) === pc);
        if (kept) set(placeTab(get(), kept) ?? {});
      }
      const s = get();
      // A new session that is already open and not started is brought forward rather than opened again
      const open = fresh
        ? undefined
        : (slot === undefined ? openTabs(s) : tabsAt(s, slot)).find((id) => isDraft(id) && !s.drafts[id]?.busy && draftOn(s.drafts[id]) === pc);
      if (open !== undefined) {
        void get().openInPane(open);
        get().insertIntoComposer(open, prompt);
        return;
      }
      const id = `draft:${crypto.randomUUID()}`;
      set({
        drafts: {
          ...s.drafts,
          [id]: {
            ...startOn(pc),
            worktree: s.settings.worktree_default,
            chat: false,
            choices: {},
            busy: false,
            error: null,
          },
        },
      });
      void get().openInPane(id, slot, "new-session");
      if (prompt) get().insertIntoComposer(id, prompt);
    },

    moveDraft: (id, pc) =>
      get().updateDraft(id, { ...startOn(pc), base: null, choices: {}, compare: get().drafts[id]?.compare && [], compareChoices: {}, error: null }),

    updateDraft: (id, patch) => set((s) => (s.drafts[id] ? { drafts: { ...s.drafts, [id]: { ...s.drafts[id], ...patch } } } : s)),

    startUltraDraft: async (id, request, form, attachments = []) => {
      get().updateDraft(id, { startingUltra: attachments.length ? { ...request, attached: attachments } : request, ultraForm: form });
      // Titled by the goal's first line, as a first prompt would title it
      const session = await get().startDraft(id, "", [], [], ultraTitleOf(request));
      if (!session) {
        get().updateDraft(id, { startingUltra: undefined });
        return;
      }
      try {
        const workflow = await api.requestUltraWorkflow(
          session,
          request,
          attachments.map((a) => a.wire),
        );
        // The workflow's own tab takes the place of its session's, which has nothing to show yet
        set((s) => ({
          ...swapTab(s, session, ultraPaneOf(session, workflow.id)),
          ...withoutStartingUltra(s, session),
          workflows: { ...s.workflows, [workflow.id]: mergeWorkflow(s.workflows[workflow.id], workflow) },
          workflowsBySession: indexWorkflows(s.workflowsBySession, [workflow]),
          ultraRuns: withRun(s.ultraRuns, workflow, true),
        }));
      } catch (e) {
        // The session is there: say why nothing runs, where the person now looks, with the goal ready to send again
        saveComposerDraft(session, { text: request.goal, recipients: [], attachments });
        set((s) => {
          const view = s.sessions[session];
          return view
            ? { sessions: { ...s.sessions, [session]: { ...view, startingUltra: undefined, transcript: addNotice(view.transcript, String(e), "error") } } }
            : s;
        });
      }
    },

    startDraft: async (id, prompt, attachments = [], recipients = [], title) => {
      const { drafts, infoCache, sessions } = get();
      const d = drafts[id];
      if (!d?.profile || d.busy) return null;
      // A first message to other sessions: "@a @b text". The addresses are not part of what is sent
      const range = recipients.length ? recipientMentions(prompt, recipients) : null;
      const body = range ? prompt.slice(range.leadEnd).trim() : prompt;
      if (recipients.length) {
        const gone = (r: SessionRecipient) => recipientProfile(r) === null && (!sessions[r.id] || !isListed(sessions[r.id]));
        if (!range?.all || recipients.some(gone)) {
          get().updateDraft(id, { error: t("composer.sessionRecipientUnavailable") });
          return null;
        }
        if (d.chat && recipients.some((r) => recipientProfile(r) !== null)) {
          get().updateDraft(id, { error: t("composer.profileRecipientUnavailable") });
          return null;
        }
        if (!body && attachments.length === 0) return null;
      }
      const recipient = recipients.find((r) => recipientProfile(r) === null);
      const choices = draftModelChoice(infoCache[d.profile], d.chat ? { model: d.choices.model, thought_level: d.choices.thought_level } : d.choices);
      const previews = attachments.map((file) => file.preview);
      const target = recipient ? sessions[recipient.id]?.record : undefined;
      const startingPrompt: TranscriptItem | undefined =
        body.trim() || previews.length
          ? target
            ? { kind: "user", text: body, attachments: previews, at: Date.now(), recipient: { id: target.id, title: target.title } }
            : recipients.length
              ? { kind: "user", text: profileInstruction(prompt, recipients, body), attachments: previews, at: Date.now(), profiles: recipients }
              : promptItem(body, previews, Date.now())
          : undefined;
      get().updateDraft(id, { busy: true, error: null, agentFailed: undefined, startingPrompt });
      let createdId: string | undefined;
      const showSession = (record: SessionRecord) => {
        createdId = record.id;
        set((s) => {
          const cur = s.sessions[record.id] ?? { ...newView(record), historyLoaded: true };
          return {
            ...swapTab(s, id, record.id),
            sessions: { ...s.sessions, [record.id]: { ...cur, sendingFirstPrompt: true, startingPrompt, startingUltra: s.drafts[id]?.startingUltra } },
          };
        });
      };
      try {
        if (!d.chat && !mayUse(d.repo) && !(await askTrust(d.repo))) {
          get().updateDraft(id, { busy: false, startingPrompt: undefined });
          return null;
        }
        // A folder that is not a git repository has no worktree to start in
        if (!d.chat && (d.worktree || d.compare) && !(await get().checkGitFolder(d.repo))) {
          get().updateDraft(id, { worktree: false, compare: null, busy: false, error: t("draft.notGit"), startingPrompt: undefined });
          return null;
        }
        try {
          if (!d.chat) localStorage.setItem(keyOn(LAST_REPO_KEY, computerOf(d.repo)), d.repo);
          localStorage.setItem(keyOn(LAST_PROFILE_KEY, computerOf(d.profile)), d.profile);
        } catch {
          // Continue even if saving fails
        }
        const sessionTitle = title || body.trim().split("\n")[0].slice(0, 40) || (d.chat ? t("store.newChatTitle") : t("store.newSessionTitle"));
        const rec = d.chat
          ? await api.startChat(d.profile, sessionTitle, showSession)
          : await api.startSession(
              { profile: d.profile, repo: d.repo, title: sessionTitle, worktree: d.worktree, branch: d.worktree ? { base: d.base, hint: body } : undefined },
              showSession,
            );
        if (!createdId) showSession(rec);
        // Apply the model / effort / mode chosen in the draft before the first prompt (conversations use Ask / Auto instead of raw ACP modes)
        const choiceError = await applyStartingChoices(
          rec,
          choices,
          d.chat ? undefined : get().settings.default_mode,
          d.chat ? undefined : infoCache[d.profile],
        );
        if (d.chat && d.approvalMode && d.approvalMode !== "ask") {
          await get().setApprovalMode(rec.id, d.approvalMode);
        }
        // Each prompt after the first is a turn of its own
        const [firstPrompt, ...furtherPrompts] = recipients.length ? await handoffPrompts(rec.id, recipients, prompt, body) : [body];
        for (const further of furtherPrompts) get().enqueue(rec.id, further, attachments, true);
        set((s) => {
          const tabs = swapTab(s, id, rec.id);
          const drafts = { ...s.drafts };
          delete drafts[id];
          dropComposerDrafts([id]);
          forgetGithubStart(id);
          // The view may already be there from SessionCreated, made before the workspace was set: keep it, with this record
          const cur = s.sessions[rec.id];
          const sessions = { ...s.sessions, [rec.id]: cur ? { ...cur, record: rec } : { ...newView(rec), historyLoaded: true } };
          return { ...tabs, drafts, sessions };
        });
        await sendStartingPrompt(rec.id, firstPrompt, attachments, choiceError, recipients.length > 0);
        return rec.id;
      } catch (e) {
        const session = createdId;
        if (session) {
          set((s) => {
            const view = s.sessions[session];
            if (!view) return s;
            // Preserve the draft and allow a retry if workspace setup or startup failed.
            return {
              ...swapTab(s, session, id),
              sessions: { ...s.sessions, [session]: { ...view, sendingFirstPrompt: false, startingPrompt: undefined, startingUltra: undefined } },
              drafts: {
                ...s.drafts,
                [id]: {
                  ...d,
                  busy: false,
                  error: String(e),
                  agentFailed: true,
                  retryInput: { text: d.startingUltra?.goal ?? prompt, attachments: d.startingUltra?.attached ?? attachments, recipients },
                },
              },
            };
          });
        }
        get().updateDraft(id, { busy: false, error: String(e), startingPrompt: undefined });
        return null;
      } finally {
        const session = createdId;
        if (session) {
          set((s) => {
            const view = s.sessions[session];
            return view?.sendingFirstPrompt ? { sessions: { ...s.sessions, [session]: { ...view, sendingFirstPrompt: false } } } : s;
          });
        }
      }
    },

    adoptCliSession: async (draftId, acpSessionId, title) => {
      const d = get().drafts[draftId];
      if (!d?.profile || d.busy) return;
      get().updateDraft(draftId, { busy: true, error: null });
      // The session takes the draft's pane as soon as its record exists, and fills in while the agent loads it
      let createdId: string | undefined;
      const showSession = (record: SessionRecord) => {
        createdId = record.id;
        set((s) => {
          const cur = s.sessions[record.id] ?? { ...newView(record), historyLoaded: true };
          return { ...swapTab(s, draftId, record.id), sessions: { ...s.sessions, [record.id]: cur } };
        });
      };
      try {
        if (!mayUse(d.repo) && !(await askTrust(d.repo))) {
          get().updateDraft(draftId, { busy: false });
          return;
        }
        const rec = await api.adoptCliSession(d.profile, d.repo, acpSessionId, title, d.worktree, showSession);
        // The conversation is the history the agent resent, copied into the log after SessionCreated
        set((s) => {
          const cur = s.sessions[rec.id] ?? newView(rec);
          const drafts = { ...s.drafts };
          delete drafts[draftId];
          dropComposerDrafts([draftId]);
          forgetGithubStart(draftId);
          return { drafts, sessions: { ...s.sessions, [rec.id]: { ...cur, record: rec, historyLoaded: false } } };
        });
        if (createdId) await loadSession(rec.id);
        else {
          const pane = paneOf(get(), draftId);
          await get().openInPane(rec.id, pane, `${draftId}:cli`);
        }
      } catch (e) {
        // Back to the draft with the reason, so another conversation can be picked
        const session = createdId;
        if (session) set((s) => ({ ...swapTab(s, session, draftId) }));
        get().updateDraft(draftId, { busy: false, error: String(e) });
      }
    },
  }) satisfies Partial<State>;
