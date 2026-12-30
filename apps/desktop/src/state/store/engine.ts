// Startup, and taking in what the engine and the artifact bridge send

import { api, inTauri, onArtifactEvent, onEngineEvent, thisWindow } from "@/lib/api";
import { isStopped, type PendingMail } from "@/lib/types";
import { notify } from "@/lib/notify";
import { t } from "@/i18n";
import { applyTheme } from "@/lib/theme";
import type { GetState, SessionView, SetState, State } from "./types";
import { filterView, type SessionLayout, shownTabs, tabOwner } from "../sessionLayouts";
import { beginTurn } from "../transcript";
import { deferredSteering, scheduleSteering, scheduleStreamEvent, takePendingStreamEvents } from "./stream";
import { BUSY, isListed, newView } from "./sessions";
import { scheduleEviction } from "./eviction";
import { setSetupProgress } from "../setups";
import { applyStreamEvents, indexWorkflows, mergeWorkflow, reduceEvent, updateLiveTurn } from "./reduce";
import { reduceSubagentEvent } from "../subagentViews";
import { loadSession, maybeUpdateInfoCache } from "./history";
import { ultraTargetOf } from "../paneIds";
import { openTabs, visibleSessions } from "./tabs";
import { readLayout, restoreLayout } from "./savedLayout";
import { applyLang, applyScale, withoutLeaving } from "./settings";
import { leaves } from "../layout";
import { changeView } from "./views";
import { computerOf } from "@/lib/computerMark";
import { standsForUltra, withRun } from "./ultraRuns";
import { forgetPr } from "../gitStatus";
import { watchPrs } from "../prWatch";
import { followLinks, rememberedSessions } from "./links";

/** Engine event listener (only one per window, even if the store is reloaded during development) */
const engineListener = ((globalThis as { __plyfoldEngineListener?: { current: Promise<() => void> | null } }).__plyfoldEngineListener ??= { current: null });
/** Open Artifact bridge event listener (only one per window) */
const artifactListener = ((globalThis as { __plyfoldArtifactListener?: { current: Promise<() => void> | null } }).__plyfoldArtifactListener ??= {
  current: null,
});

/** `savedView`: the view that was on screen in the last run, put back once the sessions are known */
export const engineActions = (set: SetState, get: GetState, savedView: SessionLayout | null) => {
  // Per store, not per module: a store reloaded during development starts again
  let initStarted = false;
  return {
    applyArtifactEvent: (event) => {
      switch (event.kind) {
        case "open_artifact":
          // An agent made it, so it waits at Home when another screen is open
          withoutLeaving(set, get, () => get().openArtifact(event.url, "app:artifacts"));
          break;
        case "turn_started":
          // Do not flush buffered streaming updates first so the user bubble precedes any chunks from this turn.
          set((s) => {
            const cur = s.sessions[event.session];
            if (!cur || !cur.historyLoaded) return s;
            return {
              sessions: {
                ...s.sessions,
                [event.session]: { ...cur, transcript: beginTurn(cur.transcript, event.text), lastError: null },
              },
            };
          });
          break;
        case "enqueue_prompt": {
          if (!get().sessions[event.session]) return;
          get().enqueue(event.session, event.text, []);
          if (!get().sessions[event.session]?.transcript.inTurn) get().sendQueued(event.session);
          break;
        }
      }
    },
    resumes: {},
    mail: {},
    ready: false,

    init: async () => {
      // StrictMode runs effects twice in development. ready is set only after loading, so mark it as started up front
      if (!inTauri || get().ready || initStarted) return;
      initStarted = true;
      // Only one listener per window. If the store is reloaded during development, remove the old one
      // (with two, every event arrives twice and message text gets doubled)
      const prev = engineListener.current;
      const next = onEngineEvent((e) => {
        if (e.type === "turn_ended" || (e.type === "status" && isStopped(e.status))) deferredSteering.delete(e.session_id);
        // When a turn ends, send queued instructions (not after a cancel or error; they stay queued)
        // (a stop chosen by "send now" is the exception: the message that asked for it goes out)
        if (e.type === "turn_ended" && !e.error && !e.limited && (e.stop_reason !== "cancelled" || get().queues[e.session_id]?.[0]?.now))
          queueMicrotask(() => get().sendQueued(e.session_id));
        // A session that stops working may make room for a queued task
        if (e.type === "status") queueMicrotask(() => void get().pumpTasks());
        // A finished turn can leave one more loaded transcript nobody is looking at. The turn ends before the
        // session turns idle, so its status change is what makes it a candidate
        if (e.type === "turn_ended" || (e.type === "status" && !BUSY.includes(e.status))) scheduleEviction();
        if (e.type === "workspace_changed" && (get().records[e.session.id]?.linked_pr ?? null) !== (e.session.linked_pr ?? null)) forgetPr(e.session.id);
        if (e.type === "resume_scheduled") {
          set((s) => {
            const resumes = { ...s.resumes };
            if (e.at) resumes[e.session_id] = e.at;
            else delete resumes[e.session_id];
            return { resumes };
          });
        }
        if (e.type === "setup") {
          setSetupProgress(e.session_id, e.progress);
          return;
        }
        if (e.type === "mail_waiting") {
          set((s) => ({ mail: { ...s.mail, [e.session_id]: [...(s.mail[e.session_id] ?? []).filter((m) => m.id !== e.mail.id), e.mail] } }));
          return;
        }
        if (e.type === "mail_resolved") {
          set((s) => {
            const rest = (s.mail[e.session_id] ?? []).filter((m) => m.id !== e.mail_id);
            const mail = { ...s.mail };
            if (rest.length) mail[e.session_id] = rest;
            else delete mail[e.session_id];
            return { mail };
          });
          return;
        }
        if (e.type === "plugin_notify") {
          notify({ title: e.title, body: e.body, session: e.session_id });
          return;
        }
        if (e.type === "workflow") {
          const before = get().workflows[e.workflow.id];
          const { notify_permission, notify_workflow } = get().settings;
          const asking = get().sessions[e.workflow.session_id]?.record.title ?? t("store.fallbackTitle");
          const note = (body: string, quiet = false) => notify({ title: asking, body, session: e.workflow.session_id, quiet });
          if (e.workflow.status === "pending" && before?.status !== "pending" && notify_permission !== false) note(t("subagent.wfRequested"));
          if (e.workflow.question && e.workflow.question.question !== before?.question?.question && notify_permission !== false)
            note(t("subagent.wfQuestionAsked", { title: e.workflow.title }));
          // Stopped is the person's own doing
          if (before?.status === "running" && notify_workflow !== false) {
            if (e.workflow.status === "done") note(t("store.notifyWorkflowDone", { title: e.workflow.title }), true);
            if (e.workflow.status === "failed") note(t("store.notifyWorkflowFailed", { title: e.workflow.title }));
          }
          if (e.workflow.ultra && !get().ultraRuns[e.workflow.id]) void get().loadUltraRuns(computerOf(e.workflow.id));
          const failedNow = before?.status === "running" && e.workflow.status === "failed";
          set((s) => ({
            workflows: { ...s.workflows, [e.workflow.id]: mergeWorkflow(s.workflows[e.workflow.id], e.workflow) },
            workflowsBySession: indexWorkflows(s.workflowsBySession, [e.workflow]),
            ultraRuns: withRun(s.ultraRuns, e.workflow),
            ...(failedNow ? { failedWorkflows: { ...s.failedWorkflows, [e.workflow.id]: e.workflow.finished_at ?? Date.now() } } : {}),
          }));
          return;
        }
        if (e.type === "approval_mode") {
          set((s) => ({ approvalModes: { ...s.approvalModes, [e.session_id]: e.mode } }));
          return;
        }
        if (e.type === "update" || e.type === "subagent_update") {
          // A prompt sent from here is on screen since it was sent
          if (e.update.sessionUpdate === "plyfold_mailbox_turn" && e.update.sender === thisWindow) return;
          scheduleStreamEvent(e);
          return;
        }
        const pending = takePendingStreamEvents();
        let drainedToolSessions: Set<string> | null = null;
        set((s) => {
          let baseSessions = s.sessions;
          let baseSubagents = s.subagents;
          let baseSubagentsByParent = s.subagentsByParent;
          let backgroundNotices = s.backgroundNotices;
          if (pending.length) {
            const applied = applyStreamEvents(baseSessions, baseSubagents, baseSubagentsByParent, backgroundNotices, pending);
            baseSessions = applied.sessions;
            baseSubagents = applied.subagents;
            baseSubagentsByParent = applied.subagentsByParent;
            if (applied.backgroundNotices !== backgroundNotices) scheduleEviction();
            backgroundNotices = applied.backgroundNotices;
            if (applied.toolSessions.size) drainedToolSessions = applied.toolSessions;
          }
          const sessions = reduceEvent(baseSessions, e);
          const subReduced = reduceSubagentEvent(baseSubagents, baseSubagentsByParent, e);
          const patch: Partial<State> = {};
          if (sessions !== s.sessions) patch.sessions = sessions;
          if (subReduced.subagents !== s.subagents) patch.subagents = subReduced.subagents;
          if (subReduced.subagentsByParent !== s.subagentsByParent) patch.subagentsByParent = subReduced.subagentsByParent;
          if (backgroundNotices !== s.backgroundNotices) patch.backgroundNotices = backgroundNotices;
          if (e.type === "live_turn") {
            if (sessions[e.session_id]?.info) patch.liveTurns = updateLiveTurn(s.liveTurns, e.session_id, e.live);
            if (patch.sessions) {
              patch.records = s.records;
              patch.pending = s.pending;
            }
            return Object.keys(patch).length ? patch : s;
          }
          if (e.type === "info") {
            const view = sessions[e.session_id];
            if (view) {
              patch.liveTurns = updateLiveTurn(s.liveTurns, e.session_id, e.info.live);
              const infoCache = maybeUpdateInfoCache(s.infoCache, view.record.profile, e.info);
              if (infoCache) patch.infoCache = infoCache;
            }
          }
          // Also post a macOS notification when the app isn't in focus
          const subject = baseSessions[(e as { session_id?: string }).session_id ?? ""];
          // A side chat is answered in front of the user (skip desktop notifications)
          if (subject?.record.side_of) return Object.keys(patch).length ? patch : s;
          const title = subject?.record.title ?? t("store.fallbackTitle");
          const sessionId = (e as { session_id?: string }).session_id;
          // A turn that finished well posts without a sound: nothing waits on the person
          const note = (body: string, quiet = false) => notify({ title, body, session: sessionId, quiet });
          const { notify_permission, notify_turn_end, notify_delegate, notify_limit, notify_stalled } = get().settings;
          if (e.type === "permission_requested" && notify_permission !== false) note(t("store.notifyPermission"));
          if (e.type === "form_requested" && notify_permission !== false) note(t("permission.question"));
          if (e.type === "status" && e.status === "stalled" && subject && subject.record.status !== "stalled" && notify_stalled !== false)
            note(t("store.notifyStalled"));
          if (e.type === "turn_ended") {
            // A workflow's sessions report through the workflow; a delegated session has its own switch
            const inWorkflow = Object.values(s.workflows).some((w) => w.agents.some((a) => a.session === e.session_id));
            const delegated = !!subject?.record.delegate_of;
            if (e.limited) {
              if (notify_limit !== false) note(t("store.notifyLimited"));
            } else if (inWorkflow) {
              // nothing
            } else if (delegated) {
              if (notify_delegate !== false) note(e.error ? t("store.notifyError", { error: e.error }) : t("store.notifyDelegateDone"), !e.error);
            } else if (notify_turn_end !== false) {
              note(e.error ? t("store.notifyError", { error: e.error }) : t("store.notifyTurnEnded"), !e.error);
            }
          }
          // Record turn ends as notifications for sessions not on screen (or when the app isn't in focus)
          if (e.type === "turn_ended") {
            // One that stands for an Ultra Workflow is seen in that workflow's tab
            const inView = (id: string | null) =>
              id === e.session_id || (!!id && ultraTargetOf(id)?.sessionId === e.session_id && standsForUltra(s.ultraRuns, e.session_id));
            const shown = visibleSessions(s).some(inView) && document.hasFocus();
            if (!shown) patch.unread = { ...s.unread, [e.session_id]: { at: Date.now(), error: !!e.error } };
          }
          return Object.keys(patch).length ? patch : s;
        });
        if (drainedToolSessions) {
          for (const id of drainedToolSessions as Set<string>) scheduleSteering(id);
        }
        if (
          e.type === "permission_resolved" ||
          e.type === "form_resolved" ||
          (e.type === "status" && e.status === "working") ||
          (e.type === "info" && e.info.supports_steering)
        ) {
          scheduleSteering(e.session_id);
        }
      });
      engineListener.current = next;
      if (prev) void prev.then((off) => off());
      const prevArtifact = artifactListener.current;
      const nextArtifact = onArtifactEvent((e) => get().applyArtifactEvent(e));
      artifactListener.current = nextArtifact;
      if (prevArtifact) void prevArtifact.then((off) => off());
      await Promise.all([next, nextArtifact]);
      const [profiles, records, sv] = await Promise.all([api.listProfiles(), api.listSessions(), api.getSettings()]);
      const sessions: Record<string, SessionView> = {};
      for (const r of [...records, ...(await rememberedSessions())]) sessions[r.id] = newView(r);
      // Restore the previous layout and the sessions shown in panes
      const restored = restoreLayout(readLayout(), (id) => {
        const session = sessions[ultraTargetOf(id)?.sessionId ?? id];
        return !!session && isListed(session);
      });
      const layout = restored;
      applyLang(sv.settings.language);
      applyScale(sv.settings.ui_scale);
      applyTheme(sv.settings.theme);
      // Views put away: only what still exists
      const viewTabs = get().viewTabs.flatMap((tab) => {
        if (!tab.view) return [tab];
        const view = filterView(tab.view, (id) => {
          const owner = tabOwner(id, tab.view!.pages);
          return owner === null || (!!sessions[owner] && isListed(sessions[owner]));
        });
        return shownTabs(view).length ? [{ ...tab, view: { ...tab.view, ...view } }] : [];
      });
      const live = savedView;
      const current = viewTabs.find((v) => !v.view);
      set({ profiles, sessions, viewTabs, settings: sv.settings, ready: true, ...(layout ? { ...layout, paneCount: leaves(layout.layout).length } : {}) });
      // The view that was on screen, with its companion tabs (the saved layout above has only its sessions)
      if (live && current) {
        const back = changeView(get(), current.id, live);
        if (openTabs({ ...get(), ...back }).length) set(back);
      }
      void get().loadRepoNames();
      void get().loadUltraRuns();
      void api.scheduledResumes().then(
        (list) => set((s) => ({ resumes: { ...s.resumes, ...Object.fromEntries(list) } })),
        () => {},
      );
      void api.waitingMail().then(
        (list) => {
          const mail: Record<string, PendingMail[]> = {};
          for (const [session, item] of list) (mail[session] ??= []).push(item);
          set((s) => ({ mail: { ...s.mail, ...mail } }));
        },
        () => {},
      );
      void api.listTasks().then(
        (tasks) => {
          set({ tasks });
          void get().pumpTasks();
        },
        () => {},
      );
      // Only the selected tab of each pane; the others load when first selected (SessionPane, SubagentPane)
      for (const id of visibleSessions(get())) if (id && get().sessions[id] && !computerOf(id)) void loadSession(id).catch(console.error);
      void followLinks();
      watchPrs();
    },
  } satisfies Partial<State>;
};
