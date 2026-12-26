import { isStopped } from "@/lib/types";
// UI state. Engine events are received here and turned into a per-session view model

import { useEffect } from "react";
import { create } from "zustand";

import type { Attached } from "@/lib/attachments";
import { evenSizes, freeSlot, leaves, moveSlot, preset, removeSlot, setSizes, splitAt, swapSlots, validLayout, type Edge, type LayoutNode } from "./layout";
import { detachTabs, paneOf, placeTab, replaceTab, setTabs, tabsAt, type PaneTabs } from "./paneTabs";
import { resolveLang, setLang, t } from "@/i18n";
import { api, inTauri, onArtifactEvent, onEngineEvent, type ArtifactEvent } from "@/lib/api";
import { setDropZoom } from "@/lib/drop";
import { linkedPc } from "@/lib/ipc";
import { notify } from "@/lib/notify";
import { dropComposerDrafts, hasComposerDraft, saveComposerDraft } from "./composerDrafts";
import { forkPoint, rewindPoint } from "./rewind";
import { loadInfoCache, sameSnapshot, saveInfoCache, snapshot, type InfoCache } from "./infoCache";
import { commandsFromHistory } from "@/lib/commands";
import { pageReader, toPages, TRANSCRIPT_FORMAT, type Restored } from "./transcriptPages";
import { applyTheme } from "@/lib/theme";
import { profileInstruction, recipientMentions, recipientProfile, type SessionRecipient } from "@/lib/sessionAddress";
import { artifactIdOfUrl, artifactLibraryUrl } from "@/lib/urls";
import type { HistoryCursor, KeptBranch, SlashCommand, UltraRequest } from "@/lib/types";
import type {
  AgentForm,
  AppSettings,
  ApprovalMode,
  WorkflowRecord,
  Category,
  ComparisonSummary,
  SessionStatus,
  EngineEvent,
  PendingMail,
  ProfileSummary,
  ProfileUsage,
  QueuedTask,
  LiveTurn,
  SessionDetails,
  SessionInfo,
  SessionRecord,
  ShellEvent,
} from "@/lib/types";
import {
  addNotice,
  addShell,
  applySubagentHandbackMessage,
  applySubagentPromptMessage,
  applySubagentSpawnedToChild,
  applyUpdate,
  beginTurn,
  cancelPendingQuestions,
  canonicalSubagentId,
  emptyTranscript,
  endTurn,
  historyReader,
  interruptSubagentCalls,
  isBackgroundTaskOutcome,
  promptItem,
  reconcilePendingForms,
  recordFormRequested,
  recordFormResolved,
  sessionMessageText,
  syncParentSubagentCard,
  type PendingPermission,
  type Transcript,
  type TranscriptItem,
  updateShell,
  waitingOnSubagents,
} from "./transcript";
import {
  ARTIFACT_LIBRARY_PANE,
  COMPARE_MAX,
  comparePaneOf,
  diffPaneOf,
  diffSessionOf,
  filePaneOf,
  filePathOf,
  filesPaneOf,
  filesSessionOf,
  gitPaneOf,
  gitSessionOf,
  isArtifact,
  isCompare,
  isDiff,
  isDraft,
  isFile,
  isFiles,
  isGit,
  isPreview,
  isSubagent,
  isTerminal,
  subagentPaneOf,
  subagentTargetOf,
  terminalNumberOf,
  terminalPaneOf,
  terminalSessionOf,
  turnDiffPaneOf,
} from "./paneIds";
import { ensureSubagentEntry, reduceSubagentEvent, type SubagentView } from "./subagentViews";
import {
  captureView,
  parseSaved,
  serializeSaved,
  SESSION_LAYOUTS_KEY,
  shownTabs,
  tabOwner,
  filterView,
  trimSaved,
  viewOwnerOf,
  type SessionLayout,
  type ViewShape,
} from "./sessionLayouts";
import {
  besideInViews,
  newViewId,
  parseViews,
  placeView,
  putAway,
  replaceInViews,
  serializeViews,
  singleView,
  VIEW_TABS_KEY,
  viewSessions,
  viewWith,
  withoutTabs,
  type ViewTab,
} from "./viewTabs";
import { addRecentFile, parseRecentFiles, RECENT_FILES_KEY, type RecentFile } from "./recentFiles";
import { forgetGitStatus } from "./gitStatus";
import { setSetupProgress } from "./setups";

// Re-exported so components get these from the same import as the store they read them with
export * from "./paneIds";
export type { SubagentView } from "./subagentViews";

interface BackgroundNotice {
  sessionId: string;
  taskId: string;
  at: number;
}

export type NotificationReadTarget =
  | { kind: "turn"; sessionId: string; at: number }
  | { kind: "background"; sessionId: string; taskId: string; at: number }
  | { kind: "attention"; sessionId: string; status: SessionRecord["status"]; at: number };

export interface SideChat {
  /** The fork's session id, once it has started */
  id: string | null;
  /** When the main conversation was copied (shown as the age of its context) */
  openedAt: number;
  error: string | null;
}

/** Sessions listed in the UI (side chats live only inside their pane) */
export const isListedRecord = (r: SessionRecord) => !r.side_of && !r.trashed_at;
const listedByRecords = new WeakMap<Record<string, SessionRecord>, SessionRecord[]>();
export function listedRecords(records: Record<string, SessionRecord>): SessionRecord[] {
  let listed = listedByRecords.get(records);
  if (!listed) {
    listed = Object.values(records).filter(isListedRecord);
    listedByRecords.set(records, listed);
  }
  return listed;
}

/**
 * A session another session's agent started (the delegate tool). It shows under that session, like a subagent, while
 * that session is there; on its own once it is gone
 */
export const isDelegatedUnder = (r: SessionRecord, records: Record<string, SessionRecord>) => !!r.delegate_of && !!records[r.delegate_of];
/** In the side panel's subagent tab, a delegated session is named by this prefix and its session id */
const DELEGATED = "session:";
/** The subagent tab's list itself, chosen with the back button (null opens the only child directly when there is one) */
export const CHILD_LIST = "";
export const delegatedPaneId = (sessionId: string) => `${DELEGATED}${sessionId}`;
export const delegatedSessionOf = (subagentId: string | null) => (subagentId?.startsWith(DELEGATED) ? subagentId.slice(DELEGATED.length) : null);
const NO_CHILDREN: SessionRecord[] = [];
/** Children by parent, built once per records object (the sidebar asks for every row on every change) */
const childIndex = new WeakMap<Record<string, SessionRecord>, Map<string, SessionRecord[]>>();
/** The sessions `parentId`'s agent delegated to, oldest first */
export function delegatedChildren(records: Record<string, SessionRecord>, parentId: string): SessionRecord[] {
  let index = childIndex.get(records);
  if (!index) {
    index = new Map();
    for (const r of Object.values(records)) {
      if (!r.delegate_of || r.trashed_at) continue;
      const list = index.get(r.delegate_of);
      if (list) list.push(r);
      else index.set(r.delegate_of, [r]);
    }
    for (const list of index.values()) list.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
    childIndex.set(records, index);
  }
  return index.get(parentId) ?? NO_CHILDREN;
}
/** A session that is doing something (or waiting on the person) */
export const isBusyStatus = (status: SessionRecord["status"]) => status === "starting" || status === "working" || status === "awaiting_permission";
/** In the trash (restorable; shown in the sidebar's trash group) */
export const isTrashedRecord = (r: SessionRecord) => !r.side_of && !!r.trashed_at;
export const isListed = (v: SessionView) => isListedRecord(v.record);
/** Whether a session waits for the person to allow a workflow or answer its question: shown like a permission
 * request */
export const awaitsWorkflow = (s: Pick<State, "workflows" | "workflowsBySession">, sessionId: string) =>
  (s.workflowsBySession[sessionId] ?? []).some((id) => {
    const w = s.workflows[id];
    return w?.status === "pending" || (w?.status === "running" && !!w.question);
  });

export const isAsking = (v?: Pick<SessionView, "forms" | "permissions"> | null) => !!v && v.forms.length > 0 && v.permissions.length === 0;
const restingByItems = new WeakMap<TranscriptItem[], { quiet: boolean; resting: boolean }>();
/** Working, but only waiting for its subagents (see waitingOnSubagents) */
export function isResting(v?: Pick<SessionView, "record" | "transcript" | "quiet"> | null): boolean {
  if (v?.record.status !== "working") return false;
  const items = v.transcript.items;
  const quiet = !!v.quiet;
  const cached = restingByItems.get(items);
  if (cached?.quiet === quiet) return cached.resting;
  const resting = waitingOnSubagents(items, quiet);
  restingByItems.set(items, { quiet, resting });
  return resting;
}

/** The find bar of one session. `active` indexes findMatches; `token` changes when the view should scroll to it */
export interface ConversationFind {
  sessionId: string;
  query: string;
  active: number;
  token: number;
}

export interface SessionView {
  record: SessionRecord;
  info: SessionDetails | null;
  transcript: Transcript;
  permissions: PendingPermission[];
  forms: AgentForm[];
  /** Whether the conversation has been loaded from the log */
  historyLoaded: boolean;
  /** The conversation from before the context was reset is loaded too */
  whole?: boolean;
  lastError: string | null;
  sendingFirstPrompt?: boolean;
  /** The first prompt, shown while the agent starts, until the engine has recorded it */
  startingPrompt?: TranscriptItem;
  /** A stopped session is being reopened to take a prompt */
  reopening?: boolean;
  /** model / effort / mode chosen while the agent wasn't running (applied right after the next start) */
  pending: Partial<Record<Category, string>>;
  /** Slash commands from the session's log (used while the agent isn't running) */
  commands?: SlashCommand[];
  /** The main agent's last message has ended (usage arrived) and it has sent nothing since */
  quiet?: boolean;
}

/** A session not started yet (opens empty in a pane) */
export interface Draft {
  profile: string | null;
  repo: string;
  worktree: boolean;
  /** The branch a worktree starts from; null or absent: the remote's default branch (see StartBranches.default) */
  base?: string | null;
  /** An everyday conversation instead of work in a repository */
  chat: boolean;
  /** Approval mode chosen before starting a conversation (defaults to ask) */
  approvalMode?: ApprovalMode;
  /** model / effort / mode chosen before starting (applied right after start) */
  choices: Partial<Record<Category, string>>;
  /** Comparing: the profiles that each get the same prompt in a worktree of their own (null: one session) */
  compare?: string[] | null;
  /** Comparing: the model / effort / mode chosen for each profile (applied to that profile's session right after start) */
  compareChoices?: Record<string, Partial<Record<Category, string>>>;
  retryInput?: { text: string; attachments: Attached[]; recipients?: SessionRecipient[] };
  /** The first prompt, shown in place of the draft while the session starts */
  startingPrompt?: TranscriptItem;
  busy: boolean;
  error: string | null;
}

/** Whether this folder is in a git repository: true until it is known not to be (so a repository's Git view never waits) */
export function useIsGitFolder(path: string | null | undefined): boolean {
  const known = useStore((st) => (path ? st.gitFolders[path] : undefined));
  useEffect(() => {
    if (path && known === undefined) void useStore.getState().checkGitFolder(path);
  }, [path, known]);
  return known !== false;
}

/** A file to show in a session's Files view (from quick open), with the line to bring into view */
export interface FileTarget {
  /** Relative to the session's working folder, with `/` */
  rel: string;
  line?: number;
  /** Incremented on each request, so the same file can be asked for again */
  seq: number;
}

export interface FilePage {
  path: string;
  /** 1-based starting line number from `#L10` */
  line?: number;
  /** 1-based inclusive ending line number from `#L10-L20` */
  endLine?: number;
  /** Incremented on each navigation so re-clicking a link re-scrolls to the target line */
  navSeq: number;
}

export interface PreviewPage {
  url: string;
  /** Origin of the pane */
  anchor: string;
}

export interface ArtifactPage {
  /** Currently open local Open Artifact URL (the library root `/` or an editor `/a/art_...`) */
  url: string;
  /** Local root URL of the Open Artifact library (`http://127.0.0.1:<port>/`) */
  libraryUrl: string;
  /** Whether the pane started from the library (determines if editor close returns to library or closes the pane) */
  fromLibrary: boolean;
  /** Origin of the pane */
  anchor: string;
}

const LAST_REPO_KEY = "plyfold.lastRepo";
const VERDICTS_KEY = "plyfold.verdicts";
const SUMMARIES_KEY = "plyfold.comparisonSummaries";
/** Attention notices (error, stalled, waiting) the person has read: kept across restarts */
const READ_ATTENTION_KEY = "plyfold.readAttention";
function readComparisonSessions<T>(key: string): Record<string, T> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, T>) : {};
  } catch {
    return {};
  }
}
function lastRepo(): string {
  try {
    return localStorage.getItem(LAST_REPO_KEY) ?? "~/projects";
  } catch {
    return "~/projects";
  }
}

const LAST_PROFILE_KEY = "plyfold.lastProfile";

/** Size of the whole UI (webview zoom; CSS zoom in the browser preview) */
function applyScale(percent: number | undefined) {
  const f = (percent ?? 100) / 100;
  setDropZoom(f);
  if (inTauri) {
    void import("@tauri-apps/api/webview").then((w) => w.getCurrentWebview().setZoom(f)).catch(() => {});
  } else {
    document.documentElement.style.zoom = f === 1 ? "" : String(f);
  }
}

/** Set the UI language and tell the engine to use it too (for error and notice text) */
function applyLang(setting: AppSettings["language"] | undefined) {
  const lang = resolveLang(setting);
  void setLang(lang).catch(console.error);
  if (inTauri) void api.setUiLang(lang).catch(() => {});
}

/** Instruction sent mid-turn */
export interface Queued {
  key: string;
  text: string;
  attachments: Attached[];
  /** Being edited: it is not sent (nor anything after it) until the edit is saved or cancelled */
  editing?: boolean;
  /** "Send now" was chosen mid-turn: the turn is being stopped, and this goes out as soon as it has */
  now?: boolean;
  /** The agent might already have received this message, so it needs an explicit resend */
  deliveryUncertain?: boolean;
  /** This request needs a separate turn after the current work finishes */
  ownTurn?: boolean;
}
let queueSeq = 0;
const steeringRequests = new Map<string, { sendAfterTurn: boolean }>();
const deferredSteering = new Set<string>();
const openingSideChats = new Map<string, Promise<SessionRecord>>();

function needsOwnTurn(item: Queued) {
  return item.now || item.ownTurn || /^\/[^\s/]+(?=\s|$)/.test(item.text);
}

function hasForegroundTools(transcript: Transcript) {
  for (let index = transcript.items.length - 1; index >= 0; index--) {
    const item = transcript.items[index];
    if (item.kind === "stats") break;
    if (item.kind === "tool" && !item.background && (item.status === "pending" || item.status === "in_progress")) return true;
  }
  return false;
}

/**
 * The agent has just got a tool result back and is about to carry on. A follow-up goes in here, as in Claude Code, and
 * not while text is being written (it would cut that text off); without a tool call it waits for the turn to end.
 */
function atToolBoundary(transcript: Transcript) {
  for (let index = transcript.items.length - 1; index >= 0; index--) {
    const item = transcript.items[index];
    // Things the app adds beside the conversation do not move the boundary
    if (item.kind === "notice" || item.kind === "plan" || item.kind === "shell" || item.kind === "background_result") continue;
    return item.kind === "tool" && !item.background && (item.status === "completed" || item.status === "failed");
  }
  return false;
}

function scheduleSteering(id: string) {
  queueMicrotask(() => {
    if (!useStore.getState().queues[id]?.length) return;
    flushStreamEvents();
    useStore.getState().sendQueued(id, true);
  });
}

async function deliverSteer(id: string, batch: Queued[], text: string, attachments: Attached[]) {
  const request = { sendAfterTurn: false };
  steeringRequests.set(id, request);
  let delivered = false;
  let deliveryUncertain = false;
  try {
    delivered = await api.steerPrompt(
      id,
      text,
      attachments.map((attachment) => attachment.wire),
    );
    if (!delivered && useStore.getState().sessions[id]?.transcript.inTurn) deferredSteering.add(id);
  } catch {
    deliveryUncertain = true;
  } finally {
    steeringRequests.delete(id);
  }
  if (!delivered) {
    useStore.setState((s) => {
      const view = s.sessions[id];
      if (!view) return s;
      const retry = deliveryUncertain ? batch.map((item) => ({ ...item, deliveryUncertain: true })) : batch;
      const [first, ...rest] = s.queues[id] ?? [];
      const queue = first?.now ? [first, ...retry, ...rest] : [...retry, ...(s.queues[id] ?? [])];
      return {
        queues: { ...s.queues, [id]: queue },
        ...(deliveryUncertain
          ? { sessions: { ...s.sessions, [id]: { ...view, transcript: addNotice(view.transcript, t("composer.steerUnconfirmed"), "warning") } } }
          : {}),
      };
    });
  }
  if (request.sendAfterTurn) useStore.getState().sendQueued(id);
  else if (delivered) scheduleSteering(id);
}

/** An ACP update field that should be a string, or "" when the agent left it out or sent something else */
const stringField = (v: unknown) => (typeof v === "string" ? v : "");

type StreamEvent = Extract<EngineEvent, { type: "update" | "subagent_update" }>;

const STREAM_FLUSH_MS = 40;
let pendingStreamEvents: StreamEvent[] = [];
let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;

function takePendingStreamEvents(): StreamEvent[] {
  if (streamFlushTimer !== null) clearTimeout(streamFlushTimer);
  streamFlushTimer = null;
  const events = pendingStreamEvents;
  pendingStreamEvents = [];
  return events;
}

export function applyStreamEvents(
  baseSessions: Record<string, SessionView>,
  baseSubagents: Record<string, SubagentView>,
  baseSubagentsByParent: Record<string, string[]>,
  baseBackgroundNotices: BackgroundNotice[],
  events: StreamEvent[],
): {
  sessions: Record<string, SessionView>;
  subagents: Record<string, SubagentView>;
  subagentsByParent: Record<string, string[]>;
  backgroundNotices: BackgroundNotice[];
  toolSessions: Set<string>;
} {
  let sessions = baseSessions;
  let subagents = baseSubagents;
  let subagentsByParent = baseSubagentsByParent;
  // Clone each session/subagent's `items` array at most once per flush so multi-event batches do not re-copy long arrays.
  const ownedSessionItems = new Set<string>();
  const ownedSubagentItems = new Set<string>();
  const putSession = (id: string, view: SessionView) => {
    if (sessions === baseSessions) sessions = { ...baseSessions };
    sessions[id] = view;
  };
  const putSubagent = (paneId: string, view: SubagentView, source: Record<string, SubagentView>) => {
    if (source !== subagents) subagents = source;
    if (subagents === baseSubagents) subagents = { ...baseSubagents };
    subagents[paneId] = view;
  };
  const notices: BackgroundNotice[] = [];
  const toolSessions = new Set<string>();
  for (const e of events) {
    if (e.type === "subagent_update") {
      const canonicalId = canonicalSubagentId(e.subagent_id);
      const ensured = ensureSubagentEntry(subagents, subagentsByParent, e.session_id, canonicalId);
      const parentAcpSid = sessions[e.session_id]?.record.acp_session_id;
      const prevItems = ensured.entry.transcript.items;
      const inPlace = ownedSubagentItems.has(ensured.paneId);
      let transcript = ensured.entry.transcript;
      let deliveredReply: string | null = null;
      if (e.update.sessionUpdate === "session_message" || e.update.sessionUpdate === "session_message_chunk") {
        const msgText = sessionMessageText(e.update);
        const rawSender = stringField(e.update.senderSessionId);
        const rawRecipient = stringField(e.update.recipientSessionId);
        const isChunk = e.update.sessionUpdate === "session_message_chunk";
        if (msgText && rawSender && canonicalSubagentId(rawSender) === canonicalId && (!rawRecipient || rawRecipient === parentAcpSid)) {
          const msgId = stringField(e.update.messageId) || `handback-${transcript.items.length}`;
          transcript = applySubagentHandbackMessage(transcript, msgId, msgText, isChunk, Date.now(), inPlace);
          deliveredReply = msgText;
        } else if (msgText && rawRecipient && canonicalSubagentId(rawRecipient) === canonicalId) {
          transcript = applySubagentPromptMessage(transcript, msgText, isChunk, Date.now(), inPlace);
        }
      } else {
        transcript = applyUpdate(transcript, e.update, Date.now(), inPlace);
        if (e.update.sessionUpdate === "tool_call" || e.update.sessionUpdate === "tool_call_update") {
          const toolId = stringField(e.update.toolCallId);
          if (toolId) {
            for (let i = transcript.items.length - 1; i >= 0; i--) {
              const it = transcript.items[i];
              if (it.kind === "subagent_handback" && it.id === toolId) {
                if (it.status === "delivered") deliveredReply = it.message;
                break;
              }
            }
          }
        }
      }
      if (transcript.items !== prevItems) ownedSubagentItems.add(ensured.paneId);
      subagentsByParent = ensured.subagentsByParent;
      if (transcript !== ensured.entry.transcript || ensured.subagents !== subagents || (deliveredReply !== null && !ensured.entry.info.handed_back)) {
        const info = deliveredReply !== null && !ensured.entry.info.handed_back ? { ...ensured.entry.info, handed_back: true } : ensured.entry.info;
        putSubagent(ensured.paneId, { ...ensured.entry, info, transcript }, ensured.subagents);
      }
      if (deliveredReply !== null) {
        const parentView = sessions[e.session_id];
        if (parentView) {
          const parentPrevItems = parentView.transcript.items;
          const parentTranscript = syncParentSubagentCard(
            parentView.transcript,
            canonicalId,
            { handedBack: true, reply: deliveredReply || null },
            ownedSessionItems.has(e.session_id),
          );
          if (parentTranscript !== parentView.transcript) {
            if (parentTranscript.items !== parentPrevItems) ownedSessionItems.add(e.session_id);
            putSession(e.session_id, { ...parentView, transcript: parentTranscript });
          }
        }
      }
      continue;
    }
    const before = sessions[e.session_id];
    if (before) {
      const prevItems = before.transcript.items;
      const transcript = applyUpdate(before.transcript, e.update, Date.now(), ownedSessionItems.has(e.session_id));
      const kind = String(e.update.sessionUpdate);
      const quiet = kind === "usage_update" ? true : MAIN_OUTPUT.has(kind) ? false : !!before.quiet;
      if (transcript !== before.transcript || quiet !== !!before.quiet) {
        if (transcript.items !== prevItems) ownedSessionItems.add(e.session_id);
        putSession(e.session_id, quiet !== !!before.quiet ? { ...before, transcript, quiet } : { ...before, transcript });
      }
    }
    if (e.update.sessionUpdate === "subagent_spawned") {
      const rawChildId = stringField(e.update.subagentSessionId);
      if (rawChildId) {
        const ensured = ensureSubagentEntry(subagents, subagentsByParent, e.session_id, rawChildId);
        const prevItems = ensured.entry.transcript.items;
        const transcript = applySubagentSpawnedToChild(ensured.entry.transcript, e.update, Date.now(), ownedSubagentItems.has(ensured.paneId));
        if (transcript.items !== prevItems) ownedSubagentItems.add(ensured.paneId);
        subagentsByParent = ensured.subagentsByParent;
        if (transcript !== ensured.entry.transcript || ensured.subagents !== subagents) {
          putSubagent(ensured.paneId, { ...ensured.entry, transcript }, ensured.subagents);
        }
      }
    } else if (e.update.sessionUpdate === "session_message" || e.update.sessionUpdate === "session_message_chunk") {
      const rawSender = stringField(e.update.senderSessionId);
      const rawRecipient = stringField(e.update.recipientSessionId);
      const msgText = sessionMessageText(e.update);
      const parentAcpSid = before?.record.acp_session_id;
      const isChunk = e.update.sessionUpdate === "session_message_chunk";
      const senderSubKey = rawSender ? subagentPaneOf(e.session_id, canonicalSubagentId(rawSender)) : "";
      if (
        rawSender &&
        msgText &&
        ((parentAcpSid && rawSender !== parentAcpSid && rawRecipient === parentAcpSid) || (!parentAcpSid && subagents[senderSubKey]))
      ) {
        const ensured = ensureSubagentEntry(subagents, subagentsByParent, e.session_id, rawSender);
        const msgId = stringField(e.update.messageId) || `handback-${ensured.entry.transcript.items.length}`;
        const prevItems = ensured.entry.transcript.items;
        const transcript = applySubagentHandbackMessage(ensured.entry.transcript, msgId, msgText, isChunk, Date.now(), ownedSubagentItems.has(ensured.paneId));
        if (transcript.items !== prevItems) ownedSubagentItems.add(ensured.paneId);
        subagentsByParent = ensured.subagentsByParent;
        const info = ensured.entry.info.handed_back ? ensured.entry.info : { ...ensured.entry.info, handed_back: true };
        if (transcript !== ensured.entry.transcript || info !== ensured.entry.info || ensured.subagents !== subagents) {
          putSubagent(ensured.paneId, { ...ensured.entry, info, transcript }, ensured.subagents);
        }
      } else if (rawRecipient && rawRecipient !== parentAcpSid && msgText) {
        const ensured = ensureSubagentEntry(subagents, subagentsByParent, e.session_id, rawRecipient);
        const prevItems = ensured.entry.transcript.items;
        const transcript = applySubagentPromptMessage(ensured.entry.transcript, msgText, isChunk, Date.now(), ownedSubagentItems.has(ensured.paneId));
        if (transcript.items !== prevItems) ownedSubagentItems.add(ensured.paneId);
        subagentsByParent = ensured.subagentsByParent;
        if (transcript !== ensured.entry.transcript || ensured.subagents !== subagents) {
          putSubagent(ensured.paneId, { ...ensured.entry, transcript }, ensured.subagents);
        }
      }
    }
    if (e.update.sessionUpdate === "tool_call_update" || e.update.sessionUpdate === "tool_call") {
      toolSessions.add(e.session_id);
    }
    if (!before || !isListed(before) || e.update.sessionUpdate !== "async_task_state_update" || !isBackgroundTaskOutcome(e.update.state)) continue;
    const previous = before.transcript.backgroundTasks.find((task) => task.id === e.update.asyncTaskId);
    if (previous && !isBackgroundTaskOutcome(previous.state)) {
      notices.push({ sessionId: e.session_id, taskId: previous.id, at: Date.now() });
    }
  }
  const backgroundNotices = notices.length ? [...baseBackgroundNotices, ...notices].slice(-100) : baseBackgroundNotices;
  return { sessions, subagents, subagentsByParent, backgroundNotices, toolSessions };
}

function flushStreamEvents() {
  const events = takePendingStreamEvents();
  if (!events.length) return;
  let toolSessions = new Set<string>();
  let taskFinished = false;
  useStore.setState((s) => {
    const applied = applyStreamEvents(s.sessions, s.subagents, s.subagentsByParent, s.backgroundNotices, events);
    toolSessions = applied.toolSessions;
    const patch: Partial<State> = {};
    if (applied.sessions !== s.sessions) {
      patch.sessions = applied.sessions;
      patch.records = s.records;
      patch.pending = s.pending;
    }
    if (applied.subagents !== s.subagents) patch.subagents = applied.subagents;
    if (applied.subagentsByParent !== s.subagentsByParent) patch.subagentsByParent = applied.subagentsByParent;
    if (applied.backgroundNotices !== s.backgroundNotices) {
      patch.backgroundNotices = applied.backgroundNotices;
      taskFinished = true;
    }
    return Object.keys(patch).length ? patch : s;
  });
  for (const id of toolSessions) scheduleSteering(id);
  // A background task that finished may have been all that kept a session busy
  if (taskFinished) scheduleEviction();
}

let evictionScheduled = false;

/** Run evictInactiveTranscripts once after the current burst of events (after the store has settled) */
function scheduleEviction() {
  if (evictionScheduled) return;
  evictionScheduled = true;
  setTimeout(() => {
    evictionScheduled = false;
    evictInactiveTranscripts();
  }, 0);
}

function streamTargetSubagent(e: StreamEvent): string | null {
  return e.type === "subagent_update" ? e.subagent_id : null;
}

/** What the main agent sends while it works itself (text, thoughts, its own tools) */
const MAIN_OUTPUT = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

/** Queue a streamed update for the next flush (exported for tests; the engine listener is the caller) */
export function scheduleStreamEvent(e: StreamEvent) {
  const update = e.update;
  const nextText = (update.content as { text?: string } | undefined)?.text;
  const subId = streamTargetSubagent(e);
  // Coalesce consecutive chunks of the same session/subagent & stream kind even when multiple streams interleave.
  if (typeof nextText === "string") {
    for (let i = pendingStreamEvents.length - 1; i >= 0; i--) {
      const prev = pendingStreamEvents[i];
      if (prev.session_id !== e.session_id || streamTargetSubagent(prev) !== subId) continue;
      if (prev.update.sessionUpdate === update.sessionUpdate) {
        const prevText = (prev.update.content as { text?: string } | undefined)?.text;
        if (typeof prevText === "string") {
          pendingStreamEvents[i] = {
            ...prev,
            update: { ...prev.update, content: { type: (update.content as { type?: string }).type, text: prevText + nextText } },
          };
          if (streamFlushTimer === null) streamFlushTimer = setTimeout(flushStreamEvents, STREAM_FLUSH_MS);
          return;
        }
      }
      // A different update kind occurred for this stream after earlier chunks: do not reorder across it.
      break;
    }
  }
  pendingStreamEvents.push(e);
  if (streamFlushTimer === null) streamFlushTimer = setTimeout(flushStreamEvents, STREAM_FLUSH_MS);
}

/** Engine event listener (only one per window, even if the store is reloaded during development) */
const engineListener = ((globalThis as { __plyfoldEngineListener?: { current: Promise<() => void> | null } }).__plyfoldEngineListener ??= { current: null });
/** Open Artifact bridge event listener (only one per window) */
const artifactListener = ((globalThis as { __plyfoldArtifactListener?: { current: Promise<() => void> | null } }).__plyfoldArtifactListener ??= {
  current: null,
});
let initStarted = false;

// Pane layout and the sessions shown in panes (restored at launch)
const LAYOUT_KEY = "plyfold.layout";
interface Layout extends PaneTabs {
  /** The split tree (state/layout.ts) */
  layout: LayoutNode;
  /** The focused slot */
  focusedPane: number;
  sidebarOpen: boolean;
  sidebarWidth: number;
}

/** Sidebar width bounds and default (px) */
export const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 420;
export const SIDEBAR_DEFAULT = 220;
const clampSidebar = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, v))) : SIDEBAR_DEFAULT;

/** Restore the saved layout against current sessions (deleted sessions and drafts become empty panes) */
export function restoreLayout(saved: unknown, exists: (id: string) => boolean): Layout | null {
  if (!saved || typeof saved !== "object") return null;
  const o = saved as Partial<Layout> & { paneCount?: unknown };
  if (!Array.isArray(o.panes)) return null;
  // Older saves had a pane count (1 / 2 / 4) instead of a tree
  const legacy = o.paneCount === 1 || o.paneCount === 2 || o.paneCount === 4 ? preset(o.paneCount) : null;
  const layout = validLayout(o.layout) ?? legacy;
  if (!layout) return null;
  const visible = leaves(layout);
  const size = Math.max(4, ...visible.map((i) => i + 1));
  const panes: (string | null)[] = Array.from({ length: size }, () => null);
  const paneTabs: PaneTabs["paneTabs"] = {};
  const seen = new Set<string>();
  for (const slot of visible) {
    const active = o.panes[slot];
    const savedTabs = o.paneTabs?.[slot];
    const candidates: unknown[] = Array.isArray(savedTabs) ? [...savedTabs, active] : [active];
    const tabs = candidates.filter((id): id is string => {
      if (typeof id !== "string" || !restorableTab(id) || !exists(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    panes[slot] = active && tabs.includes(active) ? active : (tabs[0] ?? null);
    if (tabs.length > 1) paneTabs[slot] = tabs;
  }
  const focusedPane = typeof o.focusedPane === "number" && visible.includes(o.focusedPane) ? o.focusedPane : visible[0];
  return { panes, paneTabs, layout, focusedPane, sidebarOpen: o.sidebarOpen !== false, sidebarWidth: clampSidebar(o.sidebarWidth) };
}

function restorableTab(id: string) {
  return (
    !isDraft(id) &&
    !isPreview(id) &&
    !isArtifact(id) &&
    !isGit(id) &&
    !isDiff(id) &&
    !isFiles(id) &&
    !isFile(id) &&
    !isTerminal(id) &&
    !isCompare(id) &&
    !isSubagent(id)
  );
}

function readSessionLayouts(): Record<string, SessionLayout> {
  try {
    const raw = localStorage.getItem(SESSION_LAYOUTS_KEY);
    return raw ? parseSaved(JSON.parse(raw)) : {};
  } catch {
    return {};
  }
}

function readViewTabs(): { tabs: ViewTab[]; live: SessionLayout | null } {
  try {
    const raw = localStorage.getItem(VIEW_TABS_KEY);
    const views = raw ? parseViews(JSON.parse(raw)) : null;
    if (views) return views;
  } catch {
    // Start with one view
  }
  return { tabs: [{ id: newViewId(), view: null }], live: null };
}
/** The views of the last run. The one that was on screen is put back in init, once the sessions are known */
const savedViews = readViewTabs();

function readRecentFiles(): RecentFile[] {
  try {
    const raw = localStorage.getItem(RECENT_FILES_KEY);
    return raw ? parseRecentFiles(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

function readLayout(): unknown {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export type SessionSidePanel =
  | { tab: "subagent"; subagentId: string | null }
  | { tab: "files" }
  | { tab: "plan" }
  | { tab: "shells" }
  | { tab: "sideChat" }
  | { tab: "review" }
  /** Workflows: one of them (null: the list), and one of its sessions opened from it */
  | { tab: "workflow"; workflowId: string | null; sessionId: string | null };

export interface State extends PaneTabs {
  sessions: Record<string, SessionView>;
  liveTurns: Record<string, LiveTurn>;
  /** Session metadata decoupled from high-frequency transcript updates (only changes when a session record is added, removed, or edited). */
  records: Record<string, SessionRecord>;
  /** Pending permissions and forms by session, decoupled from high-frequency transcript updates. */
  pending: Record<string, { permissions: PendingPermission[]; forms: AgentForm[] }>;
  /** Child subagents keyed by pane id (`subagent:<parentId>:<subagentId>`). */
  subagents: Record<string, SubagentView>;
  /** Ordered child subagent pane ids per parent session id. */
  subagentsByParent: Record<string, string[]>;
  /** Right-hand companion subpanel open inside each session pane, keyed by session id. */
  sidePanels: Record<string, SessionSidePanel>;
  /** Open or switch the right-hand companion subpanel inside a session pane. */
  openSidePanel: (sessionId: string, panel: SessionSidePanel) => void;
  /** Close the right-hand companion subpanel for a session pane. */
  closeSidePanel: (sessionId: string) => void;
  /** The working view saved for each session not on screen (see state/sessionLayouts.ts) */
  sessionLayouts: Record<string, SessionLayout>;
  /** The session whose working view is on screen, as last opened from the sidebar or the jump palette */
  viewOwner: string | null;
  /**
   * Open a session the way the sidebar does: as a tab of the active pane, or where it is open already, in this view or
   * another. An empty pane that was split off takes it from another view
   */
  switchToSession: (id: string) => Promise<void>;
  /** Put a session, with its companion tabs, in a view of its own */
  openInNewView: (id: string) => Promise<void>;
  /** The views open as tabs in the title bar (see state/viewTabs.ts); the one with `view: null` is on screen */
  viewTabs: ViewTab[];
  /** Open an empty view after the one on screen, ready to be filled. One that is empty already is used as it is */
  openEmptyView: () => void;
  /** Put the view on screen away and bring another one back */
  showView: (viewId: string) => void;
  /** Close a view. Its sessions stay in the sidebar, and opening one brings the view back */
  closeView: (viewId: string) => void;
  closeOtherViews: (viewId: string) => void;
  /** Name a view; an empty name goes back to the names of its sessions */
  renameView: (viewId: string, name: string) => void;
  /** Reorder the tabs in the title bar: put a view before another one, or last (null) */
  moveView: (viewId: string, before: string | null) => void;
  /** Move a session, with its companion tabs, into another view, beside what is there */
  moveToView: (id: string, viewId: string) => void;
  /** Files opened lately, newest first */
  recentFiles: RecentFile[];
  /** Note a file opened in a session's file explorer or from a link */
  noteRecentFile: (path: string, session: string | null) => void;
  /** Open a child subagent (by default in the parent session's right subpanel, or in an explicit pane slot). */
  openSubagent: (parentId: string, subagentId: string, slot?: number) => void;
  /** Cancel a running child subagent without cancelling its parent turn. */
  cancelSubagent: (parentId: string, subagentId: string) => Promise<void>;
  sendToSession: (from: string, to: string, text: string, attachments: Attached[]) => Promise<string | null>;
  /**
   * Send a message addressed with @: to each session in a turn of its own, and to the profiles together. `text` is the
   * message as written; `body` what follows the addresses when it is not simply the rest of it. The error, if any
   */
  sendTo: (from: string, recipients: SessionRecipient[], text: string, attachments: Attached[], body?: string) => Promise<string | null>;
  drafts: Record<string, Draft>;
  previews: Record<string, PreviewPage>;
  artifacts: Record<string, ArtifactPage>;
  filePages: Record<string, FilePage>;
  /** The session that judged a comparison, by run group (kept on this machine, so the answer is found again) */
  verdicts: Record<string, string>;
  setVerdict: (group: string, session: string) => void;
  comparisonSummaries: Record<string, ComparisonSummary>;
  setComparisonSummary: (group: string, summary: ComparisonSummary) => void;
  /** Open a web page in a pane (a free one, or one more pane) */
  openPreview: (url: string, anchor: string) => void;
  setPreviewUrl: (id: string, url: string) => void;
  /** Open Open Artifact (library or a specific artifact) in its dedicated pane */
  openArtifact: (url: string, anchor: string, slot?: number) => void;
  /** Show an artifact page (the library or one artifact) in place of a browser tab */
  showArtifactIn: (tab: string, url: string) => void;
  /** Put the browser's start page in place of an artifact tab */
  showBrowserStart: (tab: string) => void;
  setArtifactUrl: (id: string, url: string, fromLibrary?: boolean) => void;
  /** Handle an event pushed from the Open Artifact harness bridge */
  applyArtifactEvent: (event: ArtifactEvent) => void;
  profiles: ProfileSummary[];
  /** Number of panes the layout shows */
  paneCount: number;
  focusedPane: number;
  searchOpen: boolean;
  /** The session whose files quick open (⌘P) searches, or null when it is closed */
  quickOpen: string | null;
  setQuickOpen: (sessionId: string | null) => void;
  /** The file each session's Files view was last asked to show */
  fileTargets: Record<string, FileTarget>;
  /** Open the session's Files view on one file */
  showInFiles: (sessionId: string, rel: string, line?: number) => void;
  /** In-pane find (⌘F) for one session, or null when the bar is closed */
  find: ConversationFind | null;
  ready: boolean;

  init: () => Promise<void>;
  /** Split the focused pane and focus the new, empty pane */
  splitFocused: (edge: Edge) => void;
  /** Make all panes in every split the same size */
  evenLayout: () => void;
  /** The pane layout (split tree); paneCount is the number of panes it shows */
  layout: LayoutNode;
  /** Resize the split at `path` (dragging a divider) */
  setSplitSizes: (path: number[], sizes: number[]) => void;
  /** Put a session (or nothing) in a new pane next to `target`. Returns the new slot */
  splitPane: (target: number, edge: Edge, id: string | null, from?: string) => number;
  /** Move a pane next to another one, or swap the two (edge "center") */
  movePane: (slot: number, target: number, edge: Edge | "center") => void;
  /** Remove a pane from the layout (its session stays in the sidebar) */
  removePane: (slot: number) => void;
  /** Put the cursor in the input of the session or draft in this pane (nothing for panes without one) */
  focusPaneInput: (slot: number) => void;
  sidebarOpen: boolean;
  toggleSidebar: () => void;
  sidebarWidth: number;
  setSidebarWidth: (px: number) => void;
  openInPane: (id: string, pane?: number, from?: string) => Promise<void>;
  selectTab: (id: string, slot: number) => void;
  dropTab: (id: string, slot: number, placement?: number | Edge) => void;
  closeTab: (slot: number, id: string) => void;
  closeTabs: (slot: number, ids: readonly string[]) => void;
  /** Open a new session draft in a free pane, optionally prefilled with a prompt */
  newDraft: (initialPrompt?: string, slot?: number, fresh?: boolean) => void;
  /** Per-profile usage over the last 30 days (shown on the new session screen). null until fetched */
  usage: ProfileUsage[] | null;
  loadUsage: () => Promise<void>;
  updateDraft: (id: string, patch: Partial<Draft>) => void;
  /** Start a draft as a real session (swapped in place in the same pane) */
  /** Start the draft's session (with a first prompt, if any); the new session's id, or null when it did not start */
  startDraft: (id: string, prompt: string, attachments?: Attached[], recipients?: SessionRecipient[], title?: string) => Promise<string | null>;
  /** Start the draft's session without a prompt and ask it for an Ultra Workflow (the approval card follows) */
  startUltraDraft: (id: string, request: UltraRequest) => Promise<void>;
  closePane: (pane: number) => void;
  /** Diff screen. With `file`, that file's diff is shown in it */
  openDiff: (id: string, scope?: "working" | "session" | "git", file?: string) => void;
  /** The file a diff pane was asked to show (by openDiff), until it has shown it */
  diffFile: { pane: string; path: string; seq: number } | null;
  /** Branches kept when their worktree was deleted, because they hold unmerged commits (shown until dismissed) */
  keptBranches: KeptBranch[];
  noteKeptBranches: (more: KeptBranch[]) => void;
  dismissKeptBranches: () => void;
  /** What one turn changed, next to the session */
  openTurnDiff: (id: string, before: string, after: string) => void;
  /** The files the session read or edited, as a pane beside it */
  openFiles: (id: string) => void;
  /** Open a local file (e.g. from a `file://` link) in a viewer pane, optionally jumping to a line range */
  openFile: (path: string, line?: number, endLine?: number) => void;
  /** Opens the session's terminal beside its pane. */
  openTerminal: (id: string, anchor?: string) => void;
  /** The comparison a session belongs to, as a pane beside it (it grows out of that session's compare button) */
  openCompare: (group: string, from: string) => void;
  /** Start one session per chosen profile, each in a worktree of its own, with the same prompt, side by side */
  startCompare: (draftId: string, prompt: string, attachments?: Attached[]) => Promise<void>;
  /** Run a finished session's first instruction again with another profile (and model) in a new worktree, side by side with it */
  rerunSession: (id: string, profile: string, model?: string) => Promise<void>;
  /** Bumped after worktree operations (so panes refetch their diff counts) */
  diffVersion: number;
  bumpDiff: () => void;
  comparisonHistoryVersion: number;
  refreshComparisonHistory: () => void;
  /** Profiles screen (kept mounted during the close animation, like the diff screen) */
  profilesView: { closing: boolean } | null;
  /** `section`: the settings section to show on opening (else the one shown last) */
  settingsView: { closing: boolean; section?: string; repo?: string } | null;
  /** Plugins screen. Profiles, Settings and Plugins cover the same area, so opening one closes the others */
  pluginsView: boolean;
  /** Per-profile config options from the last session (used by drafts) */
  infoCache: InfoCache;
  effort: EffortPreferences;
  /** Sessions whose turn finished while unseen (cleared when opened in a pane). Value is the finish time */
  unread: Record<string, { at: number; error: boolean }>;
  backgroundNotices: BackgroundNotice[];
  readAttention: Record<string, { status: SessionRecord["status"]; at: number }>;
  markNotificationsRead: (targets: NotificationReadTarget[]) => void;
  /** `repo`: the repository whose settings to show, in the "repos" section */
  openSettings: (section?: string, repo?: string) => void;
  closeSettings: () => void;
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  reloadSessions: () => Promise<void>;
  /** Move a session working in a folder directly to another folder (/cd); the error, if any */
  changeFolder: (id: string, path: string) => Promise<string | null>;
  openProfiles: () => void;
  closeProfiles: () => void;
  openPlugins: () => void;
  closePlugins: () => void;
  refreshProfiles: () => Promise<void>;
  focusPane: (pane: number) => void;
  setSearchOpen: (open: boolean) => void;
  /** Open the find bar, or close it if it is already open for this session */
  toggleFind: (sessionId: string) => void;
  /** Open the bar on a match (from ⌘K). `active` is an index into findMatches for this session */
  showFind: (sessionId: string, query: string, active: number) => void;
  setFindQuery: (query: string) => void;
  /** Move to another match. `count` is how many matches the open session has */
  stepFind: (delta: number, count: number) => void;
  closeFind: () => void;
  startSession: (args: { profile: string; repo: string; title: string; worktree: boolean; prompt?: string }) => Promise<void>;
  /** Fork into a new session. newWorktree is false only when the source agent is stopped */
  /** Hand the session over to another profile in the same workspace; the new session replaces it in its pane */
  handOver: (id: string, profile: string) => Promise<void>;
  forkSession: (id: string, newWorktree: boolean) => Promise<void>;
  /** Rewind to the person's message at `itemIndex`: a new session continues the conversation from just before it,
   * with the message back in its input. `files` also resets its worktree to the folder before that turn. The source
   * session is left as it is; a failure is noted on it */
  rewindSession: (id: string, itemIndex: number, files: boolean, attachments?: Attached[]) => Promise<void>;
  /** Fork at the agent's reply at `itemIndex`: each profile gets a new session that continues the conversation from
   * there, in a worktree holding the folder after that turn (the session's own profile when `profiles` is empty). With
   * one, `prompt` (when not blank) is sent as its first message; with several, they share a run group and get `prompt`
   * together, and the comparison opens. The source session is left as it is; a failure is noted on it */
  forkAtReply: (id: string, itemIndex: number, profiles: string[], prompt: string) => Promise<void>;
  /** Side chats, by the session they belong to. `id` is null while the fork starts */
  sideChats: Record<string, SideChat>;
  /** Open (or show again) the side chat of a session */
  openSideChat: (mainId: string) => Promise<void>;
  /**
   * Read what a profile's agent offers now, once per run of the app, when no session of it has reported yet. The
   * remembered options are what pickers show before a session starts; a CLI or provider update can add a model
   */
  refreshProfileOptions: (profile: string) => void;
  /** Open the side chat and put a quote of an answer in its input, ready for a question about it */
  askSideChat: (mainId: string, answer: string) => Promise<void>;
  /** The answer the next side-chat question is about, by side chat session id */
  sideQuotes: Record<string, string>;
  setSideQuote: (sideId: string, text: string | null) => void;
  /** Hide the side chat while keeping its conversation */
  closeSideChat: (mainId: string) => Promise<void>;
  /** Clear the side conversation and fork again from the main conversation */
  refreshSideChat: (mainId: string) => Promise<void>;
  /** Text to add to a session's input (an answer from its side chat); `n` makes each request distinct */
  composerInsert: { scope: string; text: string; n: number } | null;
  insertIntoComposer: (scope: string, text: string) => void;
  /** Open a conversation the CLI already has. The draft pane is replaced by the new session */
  adoptCliSession: (draftId: string, acpSessionId: string, title: string) => Promise<void>;
  sendPrompt: (id: string, text: string, attachments?: Attached[]) => Promise<string | null>;
  /** Run `!command` in the session's folder. The output stays in the conversation view only */
  runShell: (id: string, command: string) => Promise<void>;
  stopShell: (run: number) => void;
  /** Send a finished shell run to the agent as the next instruction (queued mid-turn) */
  sendShellOn: (id: string, run: number) => void;
  /** Instructions sent mid-turn (sent in order once the turn ends) */
  queues: Record<string, Queued[]>;
  enqueue: (id: string, text: string, attachments: Attached[], ownTurn?: boolean) => void;
  /** Submit composer input, respecting a running turn and a pending steering acknowledgement */
  submitPrompt: (id: string, text: string, attachments?: Attached[]) => void;
  unqueue: (id: string, key: string) => void;
  /** Start or stop editing a queued message (cancelling keeps the text it had) */
  editQueued: (id: string, key: string, editing: boolean) => void;
  /**
   * Save an edited queued message, with the files and recipients it has now when given. If the agent is idle and it is
   * first, it goes now. The error, if any: the message is still being edited then
   */
  saveQueued: (id: string, key: string, text: string, now?: { attachments: Attached[]; recipients: SessionRecipient[] }) => Promise<string | null>;
  /** Send the ready prefix of the queue, optionally as an addition to the current turn */
  sendQueued: (id: string, duringTurn?: boolean) => void;
  /** Whether a folder is inside a git repository (checked once per folder; a missing entry is not known yet) */
  gitFolders: Record<string, boolean>;
  checkGitFolder: (path: string) => Promise<boolean>;
  /** Send this queued message first, stopping the current turn if one is running */
  sendQueuedNow: (id: string, key: string) => Promise<void>;
  /** Stop what the session is doing so a waiting message from another session goes in now */
  sendMailNow: (id: string, mail: string) => Promise<void>;
  /** Do not deliver a waiting message from another session */
  dropMail: (id: string, mail: string) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  respondPermission: (id: string, permissionId: string, optionId: string | null) => Promise<void>;
  setCategory: (id: string, category: Category, value: string) => Promise<void>;
  /** Per-session approval mode for everyday chats and side chats (default "ask") */
  approvalModes: Record<string, ApprovalMode>;
  setApprovalMode: (id: string, mode: ApprovalMode) => Promise<void>;
  /** Workflows by id (loaded per session, then kept current by events) */
  workflows: Record<string, WorkflowRecord>;
  /** Workflow ids by the session that asked, so per-session lookups do not scan every workflow */
  workflowsBySession: Record<string, string[]>;
  /** Workflows seen failing while the app ran, and when: the inbox lists them until the person sets them aside */
  failedWorkflows: Record<string, number>;
  dismissFailedWorkflow: (id: string) => void;
  loadWorkflows: (sessionId: string) => Promise<void>;
  reopen: (id: string) => Promise<void>;
  renameSession: (id: string, title: string) => Promise<void>;
  /** Stop the agent (the log and worktree remain) */
  stopSession: (id: string) => Promise<void>;
  /** Stop an idle session's agent now, as the idle timer would (refused, with the reason, while work is going on) */
  suspendSession: (id: string) => Promise<void>;
  /** Restart the agent and reopen the same conversation, so it loads its MCP servers and settings again */
  restartSession: (id: string) => Promise<void>;
  /** Handoff notes on their way: null while the agent writes, then the note to check before the reset */
  handoffs: Record<string, string | null>;
  /** Have the agent write a handoff note, kept in `handoffs` until used or dropped */
  writeHandoff: (id: string) => Promise<void>;
  dropHandoff: (id: string) => void;
  /** The agent starts over with an empty context, given `handoff` with its next prompt */
  resetContext: (id: string, handoff?: string) => Promise<void>;
  /** Load the conversation from before the context was reset as well */
  showEarlier: (id: string) => Promise<void>;
  /** Delete along with the log. With removeWorktree, also delete the worktree and branch */
  /** Sessions whose prompt waits for a usage limit to lift, and when it goes out (ms) */
  resumes: Record<string, number>;
  /** Messages from other sessions that are waiting for the session to finish what it is doing */
  mail: Record<string, PendingMail[]>;
  /** Prompts waiting to start as sessions, first first */
  tasks: QueuedTask[];
  /** Put the draft's prompt in the queue instead of starting it now */
  queueTask: (draftId: string, prompt: string) => Promise<void>;
  cancelTask: (id: string) => Promise<void>;
  /** Start a queued task now, whatever is running */
  startTaskNow: (id: string) => Promise<void>;
  /** Start queued tasks while fewer than max_parallel sessions are busy */
  pumpTasks: () => Promise<void>;
  /** Names given to repositories' sidebar groups (path → name) */
  repoNames: Record<string, string>;
  loadRepoNames: () => Promise<void>;
  /** Rename a repository's group ("" goes back to the folder's name) */
  renameRepoGroup: (path: string, name: string) => Promise<void>;
  /** Delete for good (from the trash) */
  removeSession: (id: string, removeWorktree: boolean) => Promise<KeptBranch | null>;
  /** Move to the trash: stops the agent and closes its panes; the record and worktree stay */
  trashSession: (id: string) => Promise<void>;
  restoreSession: (id: string) => Promise<void>;
  /** Pin, unpin and place sessions in the sidebar (each entry says whether it is pinned and its rank; null leaves it unplaced) */
  arrangeSessions: (updates: { id: string; pinned: boolean; rank: number | null }[]) => Promise<void>;
  /** Resolves to the branches kept because they hold unmerged commits */
  emptyTrash: (removeWorktree: boolean) => Promise<KeptBranch[]>;
}

const newView = (record: SessionRecord): SessionView => ({
  record,
  info: null,
  transcript: emptyTranscript(),
  permissions: [],
  forms: [],
  historyLoaded: false,
  lastError: null,
  pending: {},
});

type EffortPreferences = { profiles: Record<string, string>; sessions: Record<string, string> };
const EFFORT_KEY = "plyfold.effort.v1";

function loadEffort(): EffortPreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(EFFORT_KEY) ?? "{}") as Partial<EffortPreferences> | null;
    return { profiles: saved?.profiles ?? {}, sessions: saved?.sessions ?? {} };
  } catch {
    return { profiles: {}, sessions: {} };
  }
}

function rememberEffort(record: SessionRecord, value: string, updateDefault: boolean) {
  useStore.setState((state) => {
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

/** A draft shows the last model used for its profile until the user picks another one. */
function draftModelChoice(info: SessionInfo | undefined, choices: Partial<Record<Category, string>>) {
  const model = choices.model ?? info?.config.find((o) => o.category === "model")?.current;
  return model ? { ...choices, model } : choices;
}

async function applyStartingChoices(record: SessionRecord, choices: Partial<Record<Category, string>> = {}, softMode?: string, draftInfo?: SessionInfo) {
  const antigravity = record.agent === "antigravity-acp";
  const draftMode = draftInfo?.config.find((o) => o.category === "mode")?.current ?? draftInfo?.current_mode;
  const mode = choices.mode ?? (antigravity ? (softMode && modeIds(draftInfo).includes(softMode) ? softMode : draftMode) : undefined);
  const requested = mode == null ? choices : { ...choices, mode };
  const effort = choices.thought_level ?? useStore.getState().effort.profiles[record.profile];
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
async function handoffPrompts(from: string, recipients: readonly SessionRecipient[], text: string, body?: string): Promise<string[]> {
  const { sessions } = useStore.getState();
  const rest = body ?? text.slice(recipientMentions(text, recipients)?.leadEnd ?? 0).trim();
  const peers = recipients.filter((r) => recipientProfile(r) === null);
  if (peers.some((r) => r.id === from || !sessions[r.id] || !isListed(sessions[r.id]))) throw t("composer.sessionRecipientUnavailable");
  const prompts = peers.map((r) => api.prepareSessionMessage(from, r.id, rest));
  const profiles = recipients.flatMap((r) => {
    const name = recipientProfile(r);
    return name === null ? [] : [{ name, address: r.address }];
  });
  if (profiles.length) prompts.push(api.prepareProfileTask(from, profiles, profileInstruction(text, recipients, rest)));
  return Promise.all(prompts);
}

async function sendStartingPrompt(id: string, text: string, attachments: Attached[], choiceError: string | null, ownTurn?: boolean) {
  const store = useStore.getState();
  const hasPrompt = !!text.trim() || attachments.length > 0;
  if (!choiceError) {
    if (hasPrompt) await store.sendPrompt(id, text, attachments);
    return;
  }
  // Keep the live session and its unsent input so the user can correct the choice.
  useStore.setState((s) => {
    const view = s.sessions[id];
    return view
      ? { sessions: { ...s.sessions, [id]: { ...view, startingPrompt: undefined, transcript: addNotice(view.transcript, choiceError, "warning") } } }
      : s;
  });
  if (hasPrompt) store.enqueue(id, text, attachments, ownTurn);
}

async function reopenWithChoices(id: string) {
  useStore.setState((s) => (s.sessions[id] ? { sessions: { ...s.sessions, [id]: { ...s.sessions[id], reopening: true } } } : s));
  try {
    await api.reopenSession(id);
    const s = useStore.getState();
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
    useStore.setState((state) => (state.sessions[id] ? { sessions: { ...state.sessions, [id]: { ...state.sessions[id], pending: {} } } } : state));
  } finally {
    useStore.setState((s) => (s.sessions[id] ? { sessions: { ...s.sessions, [id]: { ...s.sessions[id], reopening: false } } } : s));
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

const RUNNING: SessionStatus[] = ["idle", "working", "awaiting_permission", "stalled"];

/** Apply an engine event to the state (pure) */
/**
 * New info, reusing the old one's commands, config and modes where they did not change: the transcript and the
 * composer compare those by reference, so a fresh array of the same commands would re-render every turn
 */
export function keepUnchanged(prev: SessionDetails | null | undefined, { live: _live, ...next }: SessionInfo): SessionDetails {
  if (!prev) return next;
  const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
  return {
    ...next,
    commands: same(prev.commands, next.commands) ? prev.commands : next.commands,
    config: same(prev.config, next.config) ? prev.config : next.config,
    modes: same(prev.modes, next.modes) ? prev.modes : next.modes,
  };
}

const inTurnStatus = (status: string) => status === "working" || status === "stalled" || status === "awaiting_permission";

export function reduceEvent(sessions: Record<string, SessionView>, e: EngineEvent): Record<string, SessionView> {
  if (e.type === "workspace_changed") {
    const v = sessions[e.session.id];
    return v ? { ...sessions, [e.session.id]: { ...v, record: e.session } } : sessions;
  }
  if (e.type === "session_created") {
    if (sessions[e.session.id]?.sendingFirstPrompt) return sessions;
    return { ...sessions, [e.session.id]: { ...newView(e.session), historyLoaded: true } };
  }
  if (e.type === "workflow" || e.type === "live_turn") return sessions;
  const id = e.session_id;
  const v = sessions[id];
  if (!v) return sessions;
  const next = { ...v };
  switch (e.type) {
    case "status":
      next.record = { ...v.record, status: e.status, updated_at: Date.now() };
      // A turn starts or ends: whether its message has ended starts over
      if (inTurnStatus(e.status) !== inTurnStatus(v.record.status)) next.quiet = false;
      if (isStopped(e.status)) {
        next.permissions = [];
        next.forms = [];
        next.transcript = interruptSubagentCalls(cancelPendingQuestions(v.transcript), Date.now());
      }
      break;
    case "update": {
      const transcript = applyUpdate(v.transcript, e.update);
      // Claude Code reports usage when a message of the main agent ends: after that, until it sends more, it is not
      // generating (a slow API mid-message sends no usage, so it still counts as generating)
      const kind = String(e.update.sessionUpdate);
      const quiet = kind === "usage_update" ? true : MAIN_OUTPUT.has(kind) ? false : !!v.quiet;
      if (transcript === v.transcript && quiet === !!v.quiet) return sessions;
      next.transcript = transcript;
      if (quiet !== !!v.quiet) next.quiet = quiet;
      break;
    }
    case "subagent_updated": {
      const active = e.subagent.state === "running" || e.subagent.state === "waiting" || e.subagent.state === "requires_action";
      const transcript = syncParentSubagentCard(v.transcript, e.subagent.id, {
        state: e.subagent.state,
        stopReason: e.subagent.stop_reason,
        ...(e.subagent.handed_back ? { handedBack: true } : {}),
        ...(active ? { endedAt: null } : {}),
      });
      if (transcript === v.transcript) return sessions;
      next.transcript = transcript;
      break;
    }
    case "subagent_update":
      return sessions;
    case "permission_requested":
      next.permissions = [
        ...v.permissions,
        {
          permissionId: e.permission_id,
          title: e.title,
          toolCall: e.tool_call,
          options: e.options,
          ...(e.subagent_id ? { subagentId: e.subagent_id } : {}),
          at: Date.now(),
        },
      ];
      break;
    case "permission_resolved":
      next.permissions = v.permissions.filter((permission) => permission.permissionId !== e.permission_id);
      break;
    case "form_requested":
      next.forms = [...v.forms, { id: e.form_id, message: e.message, schema: e.schema, at: Date.now() }];
      next.transcript = recordFormRequested(v.transcript, {
        id: e.form_id,
        toolCallId: e.tool_call_id ?? null,
        message: e.message,
        schema: e.schema,
      });
      break;
    case "form_resolved":
      next.forms = v.forms.filter((form) => form.id !== e.form_id);
      next.transcript = recordFormResolved(v.transcript, e.form_id, e.outcome);
      break;
    case "turn_ended":
      next.transcript = endTurn(v.transcript, v.info?.last_turn ?? null, e.stop_reason, e.error);
      next.permissions = [];
      next.forms = [];
      break;
    case "notice":
      if (e.message.startsWith("起動:")) return sessions;
      next.transcript = addNotice(v.transcript, e.message, e.level);
      break;
    case "info": {
      next.info = keepUnchanged(v.info, e.info);
      const model = e.info.config.find((o) => o.category === "model")?.current;
      const effort = e.info.config.find((o) => o.category === "thought_level")?.current;
      if ((model && model !== v.record.model) || (effort && effort !== v.record.effort)) {
        next.record = {
          ...v.record,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        };
      }
      break;
    }
    case "renamed":
      next.record = { ...v.record, title: e.title };
      break;
  }
  return { ...sessions, [id]: next };
}

function syncRecords(
  prevSessions: Record<string, SessionView>,
  nextSessions: Record<string, SessionView>,
  prevRecords: Record<string, SessionRecord>,
): Record<string, SessionRecord> {
  if (nextSessions === prevSessions) return prevRecords;
  let count = 0;
  let same = true;
  for (const id in nextSessions) {
    count++;
    if (prevSessions[id]?.record !== nextSessions[id].record) same = false;
  }
  if (same && count === Object.keys(prevRecords).length) return prevRecords;
  const records: Record<string, SessionRecord> = {};
  for (const id in nextSessions) records[id] = nextSessions[id].record;
  return records;
}

function syncPending(prevSessions: Record<string, SessionView>, nextSessions: Record<string, SessionView>, prevPending: State["pending"]): State["pending"] {
  if (nextSessions === prevSessions) return prevPending;
  let count = 0;
  let same = true;
  for (const id in nextSessions) {
    const v = nextSessions[id];
    if (v.permissions.length || v.forms.length) {
      count++;
      const prev = prevPending[id];
      if (!prev || prev.permissions !== v.permissions || prev.forms !== v.forms) same = false;
    } else if (prevPending[id]) {
      same = false;
    }
  }
  if (same && count === Object.keys(prevPending).length) return prevPending;
  const pending: State["pending"] = {};
  for (const id in nextSessions) {
    const v = nextSessions[id];
    if (!v.permissions.length && !v.forms.length) continue;
    const prev = prevPending[id];
    pending[id] = prev && prev.permissions === v.permissions && prev.forms === v.forms ? prev : { permissions: v.permissions, forms: v.forms };
  }
  return pending;
}

/**
 * A clock read with a session's info can be older than live_turn events that arrived while it was being read: keep
 * the newer one (a later turn, or more time in the same turn). The info event at the end of a turn clears it
 */
export function fresherLiveTurn(current: LiveTurn | undefined, read: LiveTurn | null): LiveTurn | null {
  if (!current) return read;
  if (!read) return current;
  const [readStart, currentStart] = [read.started_at_ms ?? 0, current.started_at_ms ?? 0];
  if (readStart !== currentStart) return readStart > currentStart ? read : current;
  return read.elapsed_ms >= current.elapsed_ms ? read : current;
}

function updateLiveTurn(turns: State["liveTurns"], id: string, live: LiveTurn | null): State["liveTurns"] {
  if (live === (turns[id] ?? null)) return turns;
  const next = { ...turns };
  if (live) next[id] = live;
  else delete next[id];
  return next;
}

/** Profiles whose remembered options came from the agent during this run of the app */
const freshOptions = new Set<string>();

function maybeUpdateInfoCache(infoCache: InfoCache, profile: string, info: SessionInfo): InfoCache | null {
  if (info.config.length === 0) return null;
  freshOptions.add(profile);
  const snap = snapshot(info);
  if (sameSnapshot(infoCache[profile], snap)) return null;
  const next = { ...infoCache, [profile]: snap };
  saveInfoCache(next);
  return next;
}

/** A waiting workflow keeps the script it already has; once it runs, the script is not kept (it can be long) */
export function mergeWorkflow(prev: WorkflowRecord | undefined, next: WorkflowRecord): WorkflowRecord {
  return next.status === "pending" && prev?.script && !next.script ? { ...next, script: prev.script } : next;
}

/** The index of workflows by asking session, with `ids` added (oldest first, as they come) */
function indexWorkflows(index: Record<string, string[]>, records: WorkflowRecord[]): Record<string, string[]> {
  let next = index;
  for (const w of records) {
    const ids = next[w.session_id] ?? [];
    if (ids.includes(w.id)) continue;
    if (next === index) next = { ...index };
    next[w.session_id] = [...ids, w.id];
  }
  return next;
}

const NO_WORKFLOWS: string[] = [];
/** The ids of the workflows a session asked for (a stable empty list when none) */
export const workflowIdsOf = (s: Pick<State, "workflowsBySession">, sessionId: string) => s.workflowsBySession[sessionId] ?? NO_WORKFLOWS;

export const useStore = create<State>((rawSet, get, storeApi) => {
  const set: typeof rawSet = (partial, replace) => {
    const patch = (state: State) => {
      const resolved = typeof partial === "function" ? partial(state) : partial;
      // Stream patches carry the existing records/pending because chunks only affect the transcript.
      if (!resolved || resolved === state || !resolved.sessions || (resolved.records && resolved.pending)) return resolved;
      const records = resolved.records ?? syncRecords(state.sessions, resolved.sessions, state.records);
      const pending = resolved.pending ?? syncPending(state.sessions, resolved.sessions, state.pending);
      if (records === state.records && pending === state.pending) return resolved;
      const currentTurns = resolved.liveTurns ?? state.liveTurns;
      let liveTurns = currentTurns;
      if (records !== state.records) {
        for (const id in currentTurns) {
          if (resolved.sessions[id]?.info) continue;
          if (liveTurns === currentTurns) liveTurns = { ...currentTurns };
          delete liveTurns[id];
        }
      }
      return { ...resolved, records, pending, liveTurns };
    };
    return replace ? rawSet(patch as (s: State) => State, true) : rawSet(patch);
  };
  storeApi.setState = set;
  return {
    sessions: {},
    records: {},
    pending: {},
    liveTurns: {},
    subagents: {},
    subagentsByParent: {},
    sidePanels: {},
    sessionLayouts: readSessionLayouts(),
    viewOwner: null,
    viewTabs: savedViews.tabs,
    recentFiles: readRecentFiles(),
    drafts: {},
    previews: {},
    artifacts: {},
    filePages: {},
    verdicts: readComparisonSessions(VERDICTS_KEY),
    comparisonSummaries: readComparisonSessions(SUMMARIES_KEY),
    setComparisonSummary: (group, summary) =>
      set((s) => {
        const comparisonSummaries = { ...s.comparisonSummaries, [group]: summary };
        try {
          localStorage.setItem(SUMMARIES_KEY, JSON.stringify(comparisonSummaries));
        } catch {
          // Still available for this app run.
        }
        return { comparisonSummaries };
      }),
    setVerdict: (group, session) =>
      set((s) => {
        const verdicts = { ...s.verdicts, [group]: session };
        try {
          localStorage.setItem(VERDICTS_KEY, JSON.stringify(verdicts));
        } catch {
          // Not remembered, still applied
        }
        return { verdicts };
      }),
    openPreview: (url, anchor) => {
      const s = get();
      const id = `preview:${Date.now()}`;
      set({ previews: { ...s.previews, [id]: { url, anchor } } });
      // A tab in the focused pane
      void get().openInPane(id, s.focusedPane, anchor);
    },
    setPreviewUrl: (id, url) => set((s) => (s.previews[id] ? { previews: { ...s.previews, [id]: { ...s.previews[id], url } } } : s)),
    openArtifact: (url, anchor, slot) => {
      const s = get();
      const artifactId = artifactIdOfUrl(url);
      const id = artifactId ? `artifact:${artifactId}` : ARTIFACT_LIBRARY_PANE;
      const libraryUrl = artifactLibraryUrl(url) ?? url;
      const page: ArtifactPage = { url, libraryUrl, fromLibrary: !artifactId, anchor };
      const existing = paneOf(s, id);
      set({ artifacts: { ...s.artifacts, [id]: page } });
      if (existing !== undefined) {
        get().selectTab(id, existing);
        return;
      }
      void get().openInPane(id, slot ?? s.focusedPane, anchor);
    },
    showArtifactIn: (tab, url) => {
      const s = get();
      const slot = paneOf(s, tab);
      const artifactId = artifactIdOfUrl(url);
      const id = artifactId ? `artifact:${artifactId}` : ARTIFACT_LIBRARY_PANE;
      const anchor = s.previews[tab]?.anchor ?? "app:browser";
      // Already open somewhere: that tab is shown, and the browser tab it was picked in goes away
      if (slot === undefined || paneOf(s, id) !== undefined || viewWith(s.viewTabs, id)) {
        if (slot !== undefined) get().closeTab(slot, tab);
        get().openArtifact(url, anchor);
        return;
      }
      const page: ArtifactPage = { url, libraryUrl: artifactLibraryUrl(url) ?? url, fromLibrary: true, anchor };
      set({ artifacts: { ...s.artifacts, [id]: page }, ...swapTab(s, tab, id) });
      set((now) => ({ previews: Object.fromEntries(Object.entries(now.previews).filter(([key]) => key !== tab)) }));
    },
    showBrowserStart: (tab) => {
      const s = get();
      if (!s.artifacts[tab]) return;
      const id = `preview:${Date.now()}`;
      set({ previews: { ...s.previews, [id]: { url: "", anchor: s.artifacts[tab].anchor } }, ...swapTab(s, tab, id) });
      set((now) => ({ artifacts: Object.fromEntries(Object.entries(now.artifacts).filter(([key]) => key !== tab)) }));
    },
    setArtifactUrl: (id, url, fromLibrary) =>
      set((s) => {
        const current = s.artifacts[id];
        if (!current) return s;
        return {
          artifacts: {
            ...s.artifacts,
            [id]: {
              ...current,
              url,
              libraryUrl: artifactLibraryUrl(url) ?? current.libraryUrl,
              fromLibrary: fromLibrary ?? current.fromLibrary,
            },
          },
        };
      }),
    applyArtifactEvent: (event) => {
      switch (event.kind) {
        case "open_artifact":
          get().openArtifact(event.url, "app:artifacts");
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
    profiles: [],
    panes: [null, null, null, null],
    paneTabs: {},
    paneCount: 2,
    layout: preset(2),
    sidebarOpen: true,
    sidebarWidth: SIDEBAR_DEFAULT,
    focusedPane: 0,
    searchOpen: false,
    quickOpen: null,
    fileTargets: {},
    find: null,
    repoNames: {},
    tasks: [],
    resumes: {},
    mail: {},
    approvalModes: {},
    workflows: {},
    workflowsBySession: {},
    failedWorkflows: {},
    dismissFailedWorkflow: (id) =>
      set((s) => {
        if (!(id in s.failedWorkflows)) return s;
        const failedWorkflows = { ...s.failedWorkflows };
        delete failedWorkflows[id];
        return { failedWorkflows };
      }),
    diffVersion: 0,
    bumpDiff: () => set((s) => ({ diffVersion: s.diffVersion + 1 })),
    diffFile: null,
    keptBranches: [],
    noteKeptBranches: (more) => {
      if (more.length > 0) set((s) => ({ keptBranches: [...s.keptBranches.filter((b) => !more.some((m) => m.branch === b.branch)), ...more] }));
    },
    dismissKeptBranches: () => set({ keptBranches: [] }),
    comparisonHistoryVersion: 0,
    refreshComparisonHistory: () => set((s) => ({ comparisonHistoryVersion: s.comparisonHistoryVersion + 1 })),
    profilesView: null,
    settingsView: null,
    pluginsView: false,
    infoCache: loadInfoCache(),
    effort: loadEffort(),
    unread: {},
    backgroundNotices: [],
    readAttention: readComparisonSessions<{ status: SessionRecord["status"]; at: number }>(READ_ATTENTION_KEY),
    markNotificationsRead: (targets) =>
      set((s) => {
        if (!targets.length) return s;
        const unread = { ...s.unread };
        const readAttention = { ...s.readAttention };
        let backgroundNotices = s.backgroundNotices;
        for (const target of targets) {
          const { sessionId, at } = target;
          switch (target.kind) {
            case "turn":
              if (unread[sessionId]?.at === at) delete unread[sessionId];
              break;
            case "background":
              backgroundNotices = backgroundNotices.filter((notice) => notice.sessionId !== sessionId || notice.taskId !== target.taskId || notice.at !== at);
              break;
            case "attention": {
              // Read until the session leaves this status: a rename or a restart does not bring it back
              const record = s.sessions[sessionId]?.record;
              if (record?.status === target.status) readAttention[sessionId] = { status: target.status, at };
              break;
            }
          }
        }
        return { unread, backgroundNotices, readAttention };
      }),
    settings: {
      editor: "auto",
      cleanup_after_merge: false,
      stall_seconds: 120,
      worktree_default: true,
      send_key: "enter",
      steer_while_working: true,
      language: "auto",
      sidebar_density: "comfortable",
      notify_turn_end: true,
      notify_permission: true,
      notify_workflow: true,
      notify_delegate: true,
      notify_limit: true,
      notify_stalled: true,
      keybindings: {},
      ui_scale: 100,
      thoughts_expanded: false,
      default_profile: "",
      default_mode: "",
      markdown_mode: "preview",
      remote: false,
    },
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
          const failedNow = before?.status === "running" && e.workflow.status === "failed";
          set((s) => ({
            workflows: { ...s.workflows, [e.workflow.id]: mergeWorkflow(s.workflows[e.workflow.id], e.workflow) },
            workflowsBySession: indexWorkflows(s.workflowsBySession, [e.workflow]),
            ...(failedNow ? { failedWorkflows: { ...s.failedWorkflows, [e.workflow.id]: e.workflow.finished_at ?? Date.now() } } : {}),
          }));
          return;
        }
        if (e.type === "approval_mode") {
          set((s) => ({ approvalModes: { ...s.approvalModes, [e.session_id]: e.mode } }));
          return;
        }
        if (e.type === "update" || e.type === "subagent_update") {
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
            const shown = visibleSessions(s).includes(e.session_id) && document.hasFocus();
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
      for (const r of records) sessions[r.id] = newView(r);
      // Restore the previous layout and the sessions shown in panes
      const restored = restoreLayout(readLayout(), (id) => !!sessions[id] && isListed(sessions[id]));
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
      const live = savedViews.live;
      const current = viewTabs.find((v) => !v.view);
      set({ profiles, sessions, viewTabs, settings: sv.settings, ready: true, ...(layout ? { ...layout, paneCount: leaves(layout.layout).length } : {}) });
      // The view that was on screen, with its companion tabs (the saved layout above has only its sessions)
      if (live && current) {
        const back = changeView(get(), current.id, live);
        if (openTabs({ ...get(), ...back }).length) set(back);
      }
      void get().loadRepoNames();
      void api.scheduledResumes().then(
        (list) => set({ resumes: Object.fromEntries(list) }),
        () => {},
      );
      void api.waitingMail().then(
        (list) => {
          const mail: Record<string, PendingMail[]> = {};
          for (const [session, item] of list) (mail[session] ??= []).push(item);
          set({ mail });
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
      for (const id of visibleSessions(get())) if (id && get().sessions[id]) void loadSession(id).catch(console.error);
    },

    splitFocused: (edge) => {
      const slot = get().splitPane(get().focusedPane, edge, null);
      set({ focusedPane: slot });
    },
    evenLayout: () => set((s) => ({ layout: evenSizes(s.layout) })),
    setSplitSizes: (path, sizes) => set((s) => ({ layout: setSizes(s.layout, path, sizes) })),
    splitPane: (target, edge, id, from) => {
      const s = get();
      const slot = freeSlot(s.layout);
      const layout = splitAt(s.layout, target, edge, slot);
      set({ layout, ...setTabs(s, slot, [], null), paneCount: leaves(layout).length });
      if (id) void get().openInPane(id, slot, from);
      return slot;
    },
    movePane: (slot, target, edge) =>
      set((s) => {
        if (slot === target) return s;
        const layout = edge === "center" ? swapSlots(s.layout, slot, target) : moveSlot(s.layout, slot, target, edge);
        return { layout, paneCount: leaves(layout).length, focusedPane: slot };
      }),
    removePane: (slot) => {
      const s = get();
      const layout = removeSlot(s.layout, slot);
      if (!layout || layout === s.layout) return;
      const ids = tabsAt(s, slot);
      set({
        ...withoutTabResources(s, ids),
        ...setTabs(s, slot, [], null),
        layout,
        paneCount: leaves(layout).length,
        focusedPane: focusAfterClose(s.layout, layout, slot, s.focusedPane),
      });
      for (const id of ids) {
        if (get().sideChats[id]) void get().closeSideChat(id);
        if (get().sidePanels[id]) get().closeSidePanel(id);
      }
      if (s.focusedPane === slot) get().focusPaneInput(get().focusedPane);
      evictInactiveTranscripts();
    },
    focusPaneInput: (slot) => {
      const id = get().panes[slot];
      if (id && (isDraft(id) || get().sessions[id])) get().insertIntoComposer(id, "");
    },
    toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
    setSidebarWidth: (px) => set({ sidebarWidth: clampSidebar(px) }),

    openInPane: async (id, pane) => {
      // Asked for no pane in particular, a tab in another view is shown there
      if (pane === undefined && paneOf(get(), id) === undefined) {
        const elsewhere = viewWith(get().viewTabs, id);
        if (elsewhere) get().showView(elsewhere.id);
      }
      const next = placeTab(get(), id, pane);
      if (!next) return;
      set(next);
      markTabRead(get(), id);
      if (!get().sessions[id]) return;
      await loadSession(id);
      // The cursor follows a sidebar selection unless the user has moved on while it loaded.
      if (get().panes[get().focusedPane] === id) get().insertIntoComposer(id, "");
    },

    selectTab: (id, slot) => {
      if (!tabsAt(get(), slot).includes(id)) return;
      const next = placeTab(get(), id, slot);
      if (!next) return;
      set(next);
      markTabRead(get(), id);
      void loadSession(id).catch(console.error);
    },

    dropTab: (id, slot, placement) => {
      const next = placeTab(get(), id, slot, placement);
      if (!next) return;
      set(next);
      markTabRead(get(), id);
      void loadSession(id).catch(console.error);
    },

    openTurnDiff: (id, before, after) => {
      const s = get();
      const pane = turnDiffPaneOf(id, before, after);
      const shown = paneOf(s, pane);
      if (shown !== undefined) {
        get().selectTab(pane, shown);
        return;
      }
      const beside = paneOf(s, id) ?? s.focusedPane;
      const slot = get().splitPane(beside, "right", null);
      void get().openInPane(pane, slot);
    },

    openDiff: (id, scope = "working", file) => {
      const s = get();
      const pane = scope === "git" ? gitPaneOf(id) : diffPaneOf(id, scope);
      if (file && scope !== "git") set((st) => ({ diffFile: { pane, path: file, seq: (st.diffFile?.seq ?? 0) + 1 } }));
      const shown = paneOf(s, pane);
      if (shown !== undefined) {
        get().selectTab(pane, shown);
        return;
      }
      // Next to the session's pane (or the focused one)
      const beside = paneOf(s, id) ?? s.focusedPane;
      const slot = get().splitPane(beside, "right", null);
      void get().openInPane(pane, slot);
    },

    openCompare: (group, from) => {
      const pane = comparePaneOf(group);
      // Open in another view, or its session is: go there
      const elsewhere =
        paneOf(get(), pane) === undefined && (viewWith(get().viewTabs, pane) ?? (paneOf(get(), from) === undefined && viewWith(get().viewTabs, from)));
      if (elsewhere) get().showView(elsewhere.id);
      const s = get();
      const shown = paneOf(s, pane);
      if (shown !== undefined) {
        get().selectTab(pane, shown);
        return;
      }
      const beside = paneOf(s, from) ?? s.focusedPane;
      const slot = get().splitPane(beside, "right", null);
      void get().openInPane(pane, slot, `compare:${group}`);
    },

    rerunSession: async (id, profile, model) => {
      if (!get().sessions[id]?.historyLoaded) await loadSession(id);
      const src = get().sessions[id];
      const first = src?.transcript.items.find((it) => it.kind === "user");
      const repo = src?.record.repo_path;
      if (!src || !repo || !src.record.worktree_path || first?.kind !== "user") throw new Error(t("store.rerunUnavailable"));
      try {
        // The session and its rerun share a run group, which is what a comparison pane lists
        const group = src.record.run_group ?? crypto.randomUUID();
        const srcRecord = src.record.run_group ? src.record : await api.setRunGroup(id, group);
        const started = await api.startSession({
          profile,
          repo,
          title: src.record.title,
          worktree: true,
          branch: { base: src.record.base_branch, hint: first.text },
        });
        const rec = await api.setRunGroup(started.id, group);
        const modelError = await applyStartingChoices(rec, model ? { model } : {});
        set((s) => {
          const sessions = { ...s.sessions };
          sessions[id] = { ...sessions[id], record: srcRecord };
          sessions[rec.id] = sessions[rec.id] ? { ...sessions[rec.id], record: rec } : { ...newView(rec), historyLoaded: true };
          return { sessions };
        });
        get().openCompare(group, id);
        await sendStartingPrompt(rec.id, first.text, [], modelError);
      } catch (e) {
        throw new Error(t("store.rerunFailed", { error: String(e) }), { cause: e });
      }
    },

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
      get().updateDraft(id, { busy: true, error: null, startingPrompt });
      try {
        try {
          localStorage.setItem(LAST_REPO_KEY, d.repo);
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
            return { sessions, drafts, ...swapTab(s, id, rec.id) };
          });
          if (placed.length > 0) {
            const last = placed[placed.length - 1];
            const slot = paneOf(get(), last);
            if (slot !== undefined) get().splitPane(slot, "right", rec.id, `session:${rec.id}`);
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

    openSidePanel: (sessionId, panel) => {
      const normalized: SessionSidePanel =
        panel.tab === "subagent" && panel.subagentId ? { tab: "subagent", subagentId: canonicalSubagentId(panel.subagentId) } : panel;
      set((s) => ({ sidePanels: { ...s.sidePanels, [sessionId]: normalized } }));
      if (normalized.tab === "sideChat") {
        void get().openSideChat(sessionId);
      }
    },

    closeSidePanel: (sessionId) => {
      set((s) => {
        if (!s.sidePanels[sessionId]) return s;
        const sidePanels = { ...s.sidePanels };
        delete sidePanels[sessionId];
        return { sidePanels };
      });
    },

    openFiles: (id) => {
      const s = get();
      const sessionSlot = paneOf(s, id);
      if (sessionSlot === undefined) {
        void get().openInPane(id);
      } else if (s.panes[sessionSlot] !== id) {
        get().selectTab(id, sessionSlot);
      }
      get().openSidePanel(id, { tab: "files" });
    },

    openFile: (path, line, endLine) => {
      const s = get();
      const id = filePaneOf(path);
      const prev = s.filePages[id];
      const page: FilePage = { path, line, endLine, navSeq: (prev?.navSeq ?? 0) + 1 };
      set({ filePages: { ...s.filePages, [id]: page } });
      get().noteRecentFile(path, null);
      const existing = paneOf(s, id);
      if (existing !== undefined) {
        get().selectTab(id, existing);
        return;
      }
      // Reuse a slot that already holds a file viewer or touched-files tab so clicking multiple links adds tabs cleanly
      const sibling = openTabs(s).find((tab) => isFile(tab) || isFiles(tab));
      const siblingSlot = sibling ? paneOf(s, sibling) : undefined;
      if (siblingSlot !== undefined) {
        void get().openInPane(id, siblingSlot);
        return;
      }
      const empty = leaves(s.layout).find((slot) => !s.panes[slot] && tabsAt(s, slot).length === 0);
      const slot = empty !== undefined ? empty : get().splitPane(s.focusedPane, "right", null);
      void get().openInPane(id, slot);
    },

    openTerminal: (id, anchor) => {
      const s = get();
      // A new shell each time, in the focused pane: the lowest number not in use for this session
      const used = new Set(
        [...openTabs(s), ...Object.values(putAway(s.sessionLayouts, s.viewTabs)).flatMap(shownTabs)]
          .filter((tab) => isTerminal(tab) && terminalSessionOf(tab) === id)
          .map(terminalNumberOf),
      );
      let n = 1;
      while (used.has(n)) n++;
      void get().openInPane(terminalPaneOf(id, n), s.focusedPane, anchor ?? `${id}:shells`);
    },

    openSubagent: (parentId, subagentId, slot) => {
      const s = get();
      const canonical = canonicalSubagentId(subagentId);
      const pane = subagentPaneOf(parentId, canonical);
      const shown = paneOf(s, pane);
      if (s.sessions[parentId] && !s.sessions[parentId].historyLoaded) {
        void loadSession(parentId);
      }
      if (slot !== undefined) {
        void get().openInPane(pane, slot, `${parentId}:subagent`);
        return;
      }
      // Opening a subagent from its card shows it in the side panel. A tab left from an earlier pop-out would keep it
      // in the tab bar instead, so it goes
      if (shown !== undefined) get().closeTab(shown, pane);
      const parentSlot = paneOf(get(), parentId);
      if (parentSlot === undefined) {
        void get().openInPane(parentId);
      } else if (get().panes[parentSlot] !== parentId) {
        get().selectTab(parentId, parentSlot);
      }
      get().openSidePanel(parentId, { tab: "subagent", subagentId: canonical });
    },

    openProfiles: () => {
      if (linkedPc || get().profilesView) return;
      set({ profilesView: { closing: false }, settingsView: null, pluginsView: false });
    },

    closeProfiles: () => {
      const v = get().profilesView;
      if (!v || v.closing) return;
      set({ profilesView: null });
    },

    openSettings: (section, repo) => {
      if (linkedPc || (get().settingsView && !section)) return;
      set({ settingsView: { closing: false, section, repo }, profilesView: null, pluginsView: false });
    },

    openPlugins: () => {
      if (!linkedPc) set({ pluginsView: true, profilesView: null, settingsView: null });
    },
    closePlugins: () => set({ pluginsView: false }),

    closeSettings: () => {
      const v = get().settingsView;
      if (!v || v.closing) return;
      set({ settingsView: null });
    },

    saveSettings: async (patch) => {
      const prev = get().settings;
      const next = { ...prev, ...patch };
      set({ settings: next });
      if (patch.language) applyLang(next.language);
      if (patch.ui_scale) applyScale(next.ui_scale);
      if (patch.theme) applyTheme(next.theme);
      try {
        await api.saveSettings(next);
        if (patch.steer_while_working) for (const id of Object.keys(get().queues)) scheduleSteering(id);
      } catch (e) {
        set({ settings: prev });
        if (patch.language) applyLang(prev.language);
        if (patch.ui_scale) applyScale(prev.ui_scale);
        if (patch.theme) applyTheme(prev.theme);
        throw e;
      }
    },

    changeFolder: async (id, path) => {
      try {
        await api.changeFolder(id, path);
        await get().reloadSessions();
        return null;
      } catch (e) {
        return String(e);
      }
    },

    reloadSessions: async () => {
      const records = await api.listSessions();
      set((st) => {
        const sessions = { ...st.sessions };
        for (const r of records) sessions[r.id] = sessions[r.id] ? { ...sessions[r.id], record: r } : newView(r);
        return { sessions };
      });
    },

    refreshProfiles: async () => {
      if (!inTauri) return;
      set({ profiles: await api.listProfiles() });
    },

    closePane: (slot) => {
      const id = get().panes[slot];
      if (id) get().closeTab(slot, id);
      else get().removePane(slot);
    },

    closeTab: (slot, id) => get().closeTabs(slot, [id]),
    closeTabs: (slot, ids) => {
      const s = get();
      const closing = tabsAt(s, slot).filter((id) => ids.includes(id));
      if (closing.length === 0) return;
      const next = detachTabs(s, slot, closing);
      const focusedPane = next.layout === s.layout ? s.focusedPane : focusAfterClose(s.layout, next.layout, slot, s.focusedPane);
      set({ ...next, ...withoutTabResources(s, closing), focusedPane });
      for (const id of closing) {
        if (get().sideChats[id]) void get().closeSideChat(id);
        if (get().sidePanels[id]) get().closeSidePanel(id);
      }
      if (s.focusedPane === slot && s.panes[slot] !== next.panes[slot]) {
        const active = get().panes[focusedPane];
        if (active) markTabRead(get(), active);
        get().focusPaneInput(focusedPane);
      }
      // The last tab of a view takes the view with it
      const onScreen = get().viewTabs.find((v) => !v.view);
      if (onScreen && get().viewTabs.length > 1 && openTabs(get()).length === 0) get().closeView(onScreen.id);
      evictInactiveTranscripts();
    },

    sideChats: {},
    composerInsert: null,
    runShell: async (id, command) => {
      const change = (f: (t: Transcript) => Transcript) =>
        set((s) => {
          const v = s.sessions[id];
          return v ? { sessions: { ...s.sessions, [id]: { ...v, transcript: f(v.transcript) } } } : s;
        });
      // Events can arrive before the run id does
      const early: ShellEvent[] = [];
      let run: number | null = null;
      let bufferedOutput = "";
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      const flushOutput = (r: number, done?: Extract<ShellEvent, { kind: "exit" }>) => {
        if (flushTimer !== null) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        const chunk = bufferedOutput;
        bufferedOutput = "";
        if (!chunk && !done) return;
        change((t) =>
          updateShell(t, r, (item) => ({
            ...item,
            ...(chunk ? { output: item.output + chunk } : {}),
            ...(done ? { status: "done" as const, code: done.code, truncated: done.truncated } : {}),
          })),
        );
      };
      const apply = (r: number, e: ShellEvent) => {
        if (e.kind === "output") {
          bufferedOutput += e.data;
          if (flushTimer === null) flushTimer = setTimeout(() => flushOutput(r), STREAM_FLUSH_MS);
        } else {
          flushOutput(r, e);
        }
      };
      try {
        run = await api.startShell(id, command, (e) => (run === null ? early.push(e) : apply(run, e)));
      } catch (error) {
        change((t) => addNotice(t, String(error)));
        return;
      }
      const started = run;
      change((t) => addShell(t, started, command));
      for (const e of early) apply(started, e);
    },
    stopShell: (run) => void api.stopShell(run),
    sendShellOn: (id, run) => {
      const v = get().sessions[id];
      const item = v?.transcript.items.find((it) => it.kind === "shell" && it.run === run);
      if (!v || !item || item.kind !== "shell") return;
      const code = item.code === null ? "" : ` (exit ${item.code})`;
      const text = `I ran a command in the session folder${code}:\n\n~~~~\n$ ${item.command}\n${item.output.trimEnd()}\n~~~~`;
      get().submitPrompt(id, text);
    },
    insertIntoComposer: (scope, text) => set((s) => ({ composerInsert: { scope, text, n: (s.composerInsert?.n ?? 0) + 1 } })),

    openSideChat: async (mainId) => {
      if (get().sidePanels[mainId]?.tab !== "sideChat") {
        set((s) => ({ sidePanels: { ...s.sidePanels, [mainId]: { tab: "sideChat" } } }));
      }
      if (get().sideChats[mainId]) return;
      const existing = Object.values(get().sessions).find((v) => v.record.side_of === mainId && !v.record.review);
      const opening: SideChat = { id: null, openedAt: existing?.record.created_at ?? Date.now(), error: null };
      set((s) => ({ sideChats: { ...s.sideChats, [mainId]: opening } }));
      try {
        let rec = existing?.record;
        let pending = openingSideChats.get(mainId);
        if (!rec || pending) {
          if (!pending) {
            pending = api.openSideChat(mainId);
            openingSideChats.set(mainId, pending);
            void pending
              .finally(() => {
                if (openingSideChats.get(mainId) === pending) openingSideChats.delete(mainId);
              })
              .catch(() => {});
          }
          rec = await pending;
        }
        const sideRecord = rec;
        set((s) => {
          const cur = s.sessions[sideRecord.id] ?? { ...newView(sideRecord), historyLoaded: true };
          const sessions = { ...s.sessions, [sideRecord.id]: { ...cur, record: sideRecord } };
          return { sessions };
        });
        await loadSession(sideRecord.id);
        set((s) =>
          s.sideChats[mainId] === opening
            ? { sideChats: { ...s.sideChats, [mainId]: { id: sideRecord.id, openedAt: sideRecord.created_at, error: null } } }
            : s,
        );
      } catch (e) {
        set((s) => (s.sideChats[mainId] === opening ? { sideChats: { ...s.sideChats, [mainId]: { ...opening, error: String(e) } } } : s));
      }
    },

    sideQuotes: {},
    setSideQuote: (sideId, text) =>
      set((s) => {
        const rest = { ...s.sideQuotes };
        if (text) rest[sideId] = text;
        else delete rest[sideId];
        return { sideQuotes: rest };
      }),
    refreshProfileOptions: (profile) => {
      if (!inTauri || freshOptions.has(profile)) return;
      freshOptions.add(profile);
      void api.profileOptions(profile).then(
        (info) =>
          set((s) => {
            const infoCache = maybeUpdateInfoCache(s.infoCache, profile, info);
            return infoCache ? { infoCache } : s;
          }),
        // Not reachable (signed out, no key, offline): not tried again this run, so a broken profile does not start
        // its agent every time the new session screen shows it
        () => {},
      );
    },
    askSideChat: async (mainId, answer) => {
      await get().openSideChat(mainId);
      const sideId = get().sideChats[mainId]?.id;
      if (!sideId) return;
      get().setSideQuote(sideId, answer.trim());
      get().insertIntoComposer(sideId, "");
    },

    closeSideChat: async (mainId) => {
      set((s) => {
        const hadChat = !!s.sideChats[mainId];
        const hadPanel = s.sidePanels[mainId]?.tab === "sideChat";
        if (!hadChat && !hadPanel) return s;
        const patch: Partial<State> = {};
        if (hadChat) {
          const sideChats = { ...s.sideChats };
          delete sideChats[mainId];
          patch.sideChats = sideChats;
        }
        if (hadPanel) {
          const sidePanels = { ...s.sidePanels };
          delete sidePanels[mainId];
          patch.sidePanels = sidePanels;
        }
        return patch;
      });
    },

    refreshSideChat: async (mainId) => {
      const side = get().sideChats[mainId];
      if (!side) return;
      if (side.id) {
        try {
          await api.closeSideChat(side.id);
        } catch (e) {
          set((s) => (s.sideChats[mainId] === side ? { sideChats: { ...s.sideChats, [mainId]: { ...side, error: String(e) } } } : s));
          return;
        }
        set((s) => {
          const sessions = { ...s.sessions };
          const queues = { ...s.queues };
          const approvalModes = { ...s.approvalModes };
          delete sessions[side.id!];
          delete queues[side.id!];
          delete approvalModes[side.id!];
          return { sessions, queues, approvalModes };
        });
      }
      if (get().sideChats[mainId] === side) {
        await get().closeSideChat(mainId);
        await get().openSideChat(mainId);
      }
    },

    gitFolders: {},
    checkGitFolder: async (path) => {
      const known = get().gitFolders[path];
      if (known !== undefined) return known;
      let git = true;
      try {
        git = inTauri ? await api.folderIsGit(path) : true;
      } catch {
        // Unknown: treat it as a repository, as before
      }
      set((st) => ({ gitFolders: { ...st.gitFolders, [path]: git } }));
      return git;
    },

    sendToSession: (from, to, text, attachments) => get().sendTo(from, [{ id: to, address: "" }], text, attachments, text),
    sendTo: async (from, recipients, text, attachments, body) => {
      const source = get().sessions[from];
      if (!source || !isListed(source)) return t("composer.sessionRecipientUnavailable");
      let prompts: string[];
      try {
        prompts = await handoffPrompts(from, recipients, text, body);
      } catch (error) {
        return String(error);
      }
      for (const prompt of prompts) {
        const current = get();
        const session = current.sessions[from];
        if (!session) return t("composer.sessionRecipientUnavailable");
        if (session.transcript.inTurn || steeringRequests.has(from)) {
          current.enqueue(from, prompt, attachments, true);
          if (!session.transcript.inTurn) current.sendQueued(from);
          continue;
        }
        const error = await current.sendPrompt(from, prompt, attachments);
        if (error) return error;
      }
      return null;
    },
    queues: {},
    enqueue: (id, text, attachments, ownTurn) => {
      const item = { key: `q${++queueSeq}`, text, attachments, ...(ownTurn && { ownTurn }) };
      set((s) => ({ queues: { ...s.queues, [id]: [...(s.queues[id] ?? []), item] } }));
      if (!ownTurn) scheduleSteering(id);
    },
    submitPrompt: (id, text, attachments = []) => {
      const session = get().sessions[id];
      if (!session) return;
      if (session.transcript.inTurn || steeringRequests.has(id)) {
        get().enqueue(id, text, attachments);
        if (!session.transcript.inTurn) get().sendQueued(id);
      } else void get().sendPrompt(id, text, attachments);
    },
    unqueue: (id, key) => {
      set((s) => ({ queues: { ...s.queues, [id]: (s.queues[id] ?? []).filter((q) => q.key !== key) } }));
      scheduleSteering(id);
    },
    editQueued: (id, key, editing) => {
      set((s) => ({ queues: { ...s.queues, [id]: (s.queues[id] ?? []).map((q) => (q.key === key ? { ...q, editing } : q)) } }));
      if (editing) return;
      if (get().sessions[id]?.transcript.inTurn) scheduleSteering(id);
      else get().sendQueued(id);
    },
    saveQueued: async (id, key, text, now) => {
      let prompts: string[] | null = null;
      if (now?.recipients.length) {
        try {
          prompts = await handoffPrompts(id, now.recipients, text);
        } catch (error) {
          return String(error);
        }
      }
      const saved = (q: Queued): Queued[] => {
        const item: Queued = { ...q, text, editing: false, ...(now && { attachments: now.attachments, ownTurn: !!prompts }) };
        // Addressed to several sessions, it becomes a message for each, in the same place
        return prompts ? prompts.map((prompt, i) => ({ ...item, text: prompt, key: i === 0 ? key : `q${++queueSeq}` })) : [item];
      };
      set((s) => ({ queues: { ...s.queues, [id]: (s.queues[id] ?? []).flatMap((q) => (q.key === key ? saved(q) : [q])) } }));
      if (get().sessions[id]?.transcript.inTurn) scheduleSteering(id);
      else get().sendQueued(id);
      return null;
    },
    sendQueued: (id, duringTurn = false) => {
      const s = get();
      const queue = s.queues[id] ?? [];
      const [first] = queue;
      const session = s.sessions[id];
      if (!session || session.transcript.inTurn !== duringTurn) return;
      const steering = steeringRequests.get(id);
      if (steering) {
        if (!duringTurn) steering.sendAfterTurn = true;
        return;
      }
      if (!first || first.editing || first.deliveryUncertain) return;
      if (duringTurn) {
        if (needsOwnTurn(first) || deferredSteering.has(id) || s.settings.steer_while_working === false || !session.info?.supports_steering) return;
        if (session.permissions.length || session.forms.length || hasForegroundTools(session.transcript) || !atToolBoundary(session.transcript)) return;
      }

      const boundary = needsOwnTurn(first) ? 1 : queue.findIndex((item, index) => index > 0 && (item.editing || item.deliveryUncertain || needsOwnTurn(item)));
      const batch = queue.slice(0, boundary === -1 ? queue.length : boundary);
      const rest = queue.slice(batch.length);
      const text = batch
        .map((item) => item.text)
        .filter(Boolean)
        .join("\n\n");
      const attachments = batch.flatMap((item) => item.attachments);
      set({ queues: { ...s.queues, [id]: rest } });
      if (duringTurn) {
        void deliverSteer(id, batch, text, attachments);
        return;
      }
      void get()
        .sendPrompt(id, text, attachments)
        .then((error) => {
          if (!error) return;
          const retry = first.now ? [{ ...first, now: false }] : batch;
          set((s) => (s.sessions[id] ? { queues: { ...s.queues, [id]: [...retry, ...(s.queues[id] ?? [])] } } : s));
        });
    },

    sendMailNow: (id, mail) => api.sendMailNow(id, mail),
    dropMail: (id, mail) => api.dropMail(id, mail),

    sendQueuedNow: async (id, key) => {
      const queue = get().queues[id] ?? [];
      const picked = queue.find((q) => q.key === key);
      if (!picked) return;
      const busy = !!get().sessions[id]?.transcript.inTurn;
      set({ queues: { ...get().queues, [id]: [{ ...picked, editing: false, deliveryUncertain: false, now: true }, ...queue.filter((q) => q.key !== key)] } });
      if (!busy) return get().sendQueued(id);
      try {
        await api.cancel(id);
      } catch {
        // It stays first in the queue and goes out when the turn ends
        set((s) => ({ queues: { ...s.queues, [id]: (s.queues[id] ?? []).map((q) => (q.key === key ? { ...q, now: false } : q)) } }));
      }
    },

    usage: null,
    loadUsage: async () => {
      if (!inTauri) return;
      try {
        set({ usage: await api.usageSummary({ days: 30 }) });
      } catch {
        // New sessions can start even if counting fails
      }
    },

    newDraft: (initialPrompt, slot, fresh) => {
      const prompt = typeof initialPrompt === "string" ? initialPrompt : "";
      // An empty pane beside others was split off to be filled
      if (slot === undefined && !get().panes[get().focusedPane] && openTabs(get()).length > 0) slot = get().focusedPane;
      if (slot === undefined && !fresh && !openTabs(get()).some((id) => isDraft(id) && !get().drafts[id]?.busy)) {
        // One with something typed, whose view was closed
        const everywhere = new Set(get().viewTabs.flatMap((v) => (v.view ? shownTabs(v.view) : openTabs(get()))));
        const kept = Object.keys(get().drafts).find((id) => !everywhere.has(id) && !get().drafts[id].busy);
        if (kept) set(placeTab(get(), kept) ?? {});
      }
      const s = get();
      // A new session that is already open and not started is brought forward rather than opened again
      const open = fresh ? undefined : (slot === undefined ? openTabs(s) : tabsAt(s, slot)).find((id) => isDraft(id) && !s.drafts[id]?.busy);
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
            profile: defaultProfile(s.profiles, s.settings.default_profile),
            repo: lastRepo(),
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

    updateDraft: (id, patch) => set((s) => (s.drafts[id] ? { drafts: { ...s.drafts, [id]: { ...s.drafts[id], ...patch } } } : s)),

    startUltraDraft: async (id, request) => {
      // Titled by the goal's first line, as a first prompt would title it
      const session = await get().startDraft(id, "", [], [], request.title ?? request.goal.trim().split("\n")[0].slice(0, 40));
      if (!session) return;
      try {
        await api.requestUltraWorkflow(session, request);
      } catch (e) {
        // The session is there: say why nothing waits for approval, where the person now looks
        set((s) => {
          const view = s.sessions[session];
          return view ? { sessions: { ...s.sessions, [session]: { ...view, transcript: addNotice(view.transcript, String(e), "error") } } } : s;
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
      get().updateDraft(id, { busy: true, error: null, startingPrompt });
      let createdId: string | undefined;
      const showSession = (record: SessionRecord) => {
        createdId = record.id;
        set((s) => {
          const cur = s.sessions[record.id] ?? { ...newView(record), historyLoaded: true };
          return {
            ...swapTab(s, id, record.id),
            sessions: { ...s.sessions, [record.id]: { ...cur, sendingFirstPrompt: true, startingPrompt } },
          };
        });
      };
      try {
        // A folder that is not a git repository has no worktree to start in
        if (!d.chat && (d.worktree || d.compare) && !(await get().checkGitFolder(d.repo))) {
          get().updateDraft(id, { worktree: false, compare: null, busy: false, error: t("draft.notGit"), startingPrompt: undefined });
          return null;
        }
        try {
          if (!d.chat) localStorage.setItem(LAST_REPO_KEY, d.repo);
          localStorage.setItem(LAST_PROFILE_KEY, d.profile);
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
              sessions: { ...s.sessions, [session]: { ...view, sendingFirstPrompt: false, startingPrompt: undefined } },
              drafts: { ...s.drafts, [id]: { ...d, busy: false, error: String(e), retryInput: { text: prompt, attachments, recipients } } },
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

    focusPane: (focusedPane) => set({ focusedPane }),
    setSearchOpen: (searchOpen) => set({ searchOpen }),
    setQuickOpen: (quickOpen) => set({ quickOpen }),
    showInFiles: (sessionId, rel, line) => {
      const prev = get().fileTargets[sessionId];
      set((s) => ({ fileTargets: { ...s.fileTargets, [sessionId]: { rel, line, seq: (prev?.seq ?? 0) + 1 } } }));
      get().openFiles(sessionId);
    },
    toggleFind: (sessionId) =>
      set((s) => ({
        find: s.find?.sessionId === sessionId ? null : { sessionId, query: "", active: 0, token: (s.find?.token ?? 0) + 1 },
      })),
    showFind: (sessionId, query, active) => set((s) => ({ find: { sessionId, query, active, token: (s.find?.token ?? 0) + 1 } })),
    setFindQuery: (query) => set((s) => (s.find ? { find: { ...s.find, query, active: 0, token: s.find.token + 1 } } : s)),
    stepFind: (delta, count) =>
      set((s) => {
        if (!s.find || count <= 0) return s;
        return { find: { ...s.find, active: (s.find.active + delta + count) % count, token: s.find.token + 1 } };
      }),
    closeFind: () => set({ find: null }),

    startSession: async ({ prompt, ...args }) => {
      const rec = await api.startSession(args);
      await applyStartingChoices(rec);
      await get().openInPane(rec.id);
      if (prompt?.trim()) await get().sendPrompt(rec.id, prompt);
    },

    handOver: async (id, profile) => {
      const rec = await api.handOver(id, profile);
      // The new session takes the old one's pane
      const slot = paneOf(get(), id);
      if (slot !== undefined || viewWith(get().viewTabs, id)) set((s) => ({ ...swapTab(s, id, rec.id) }));
      else await get().openInPane(rec.id, undefined, `session:${id}`);
    },

    forkSession: async (id, newWorktree) => {
      const rec = await api.forkSession(id, newWorktree);
      // SessionCreated marks history as loaded, but the copied conversation is only in the log
      set((s) => {
        const cur = s.sessions[rec.id] ?? newView(rec);
        return { sessions: { ...s.sessions, [rec.id]: { ...cur, record: rec, historyLoaded: false } } };
      });
      await get().openInPane(rec.id, undefined, `session:${id}`);
    },

    rewindSession: async (id, itemIndex, files, attachments = []) => {
      const view = get().sessions[id];
      const point = view ? rewindPoint(view.transcript.items, itemIndex) : null;
      if (!view || !point) return;
      let rec: SessionRecord;
      try {
        rec = await api.rewindSession(id, point.turns, point.tree, files);
      } catch (e) {
        set((s) => {
          const v = s.sessions[id];
          return v
            ? { sessions: { ...s.sessions, [id]: { ...v, transcript: addNotice(v.transcript, t("store.rewindFailed", { error: String(e) }), "error") } } }
            : {};
        });
        return;
      }
      // The message goes back in the new session's input, to be edited and sent again
      saveComposerDraft(rec.id, { text: point.text, attachments });
      set((s) => {
        const cur = s.sessions[rec.id] ?? newView(rec);
        return { sessions: { ...s.sessions, [rec.id]: { ...cur, record: rec, historyLoaded: false } } };
      });
      await get().openInPane(rec.id, undefined, `session:${id}`);
    },

    forkAtReply: async (id, itemIndex, profiles, prompt) => {
      const view = get().sessions[id];
      const point = view ? forkPoint(view.transcript.items, itemIndex) : null;
      if (!view || !point) return;
      const picks = [...new Set(profiles.length ? profiles : [view.record.profile])].slice(0, COMPARE_MAX);
      const comparing = picks.length > 1;
      // Runs side by side need something to run
      if (comparing && !prompt.trim()) return;
      const noteOnSource = (text: string) =>
        set((s) => {
          const v = s.sessions[id];
          return v ? { sessions: { ...s.sessions, [id]: { ...v, transcript: addNotice(v.transcript, text, "error") } } } : {};
        });
      // One after another: each adds a worktree to the same repository
      const started: SessionRecord[] = [];
      let failure: unknown = null;
      const group = comparing ? crypto.randomUUID() : null;
      for (const profile of picks) {
        try {
          const forked = await api.forkSessionAt(id, point.turns, point.tree, profile === view.record.profile ? null : profile);
          started.push(group ? await api.setRunGroup(forked.id, group) : forked);
        } catch (e) {
          failure ??= e;
        }
      }
      if (started.length === 0) {
        noteOnSource(t("store.forkFailed", { error: String(failure) }));
        return;
      }
      if (failure) noteOnSource(t("store.compareStartFailed", { error: String(failure) }));
      set((s) => {
        const sessions = { ...s.sessions };
        for (const rec of started) sessions[rec.id] = { ...(sessions[rec.id] ?? { ...newView(rec), historyLoaded: true }), record: rec };
        return { sessions };
      });
      if (group) get().openCompare(group, id);
      else await get().openInPane(started[0].id, undefined, `session:${id}`);
      const { infoCache, settings } = get();
      await Promise.all(
        started.map(async (rec) => {
          // Another profile starts on its own model and the mode from Settings; the same one keeps the session's
          const own = rec.profile === view.record.profile;
          const choiceError = own
            ? null
            : await applyStartingChoices(rec, draftModelChoice(infoCache[rec.profile], {}), settings.default_mode, infoCache[rec.profile]);
          await sendStartingPrompt(rec.id, prompt, [], choiceError);
        }),
      );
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
        const rec = await api.adoptCliSession(d.profile, d.repo, acpSessionId, title, d.worktree, showSession);
        // The conversation is the history the agent resent, copied into the log after SessionCreated
        set((s) => {
          const cur = s.sessions[rec.id] ?? newView(rec);
          const drafts = { ...s.drafts };
          delete drafts[draftId];
          dropComposerDrafts([draftId]);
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

    sendPrompt: async (id, text, attachments = []) => {
      const status = get().sessions[id]?.record.status;
      // A stopped session shows the prompt and "Reopening" until it is running again
      const reopening = isStopped(status);
      const previews = attachments.map((a) => a.preview);
      const at = Date.now();
      const showPrompt = () =>
        set((s) => {
          const v = s.sessions[id];
          return v
            ? {
                sessions: {
                  ...s.sessions,
                  [id]: { ...v, startingPrompt: undefined, transcript: beginTurn(v.transcript, text, previews, at), lastError: null },
                },
              }
            : s;
        });
      if (reopening) {
        set((s) => {
          const v = s.sessions[id];
          return v
            ? {
                sessions: {
                  ...s.sessions,
                  [id]: { ...v, startingPrompt: promptItem(text, previews, at), transcript: { ...v.transcript, inTurn: true }, lastError: null },
                },
              }
            : s;
        });
      } else showPrompt();
      try {
        // Reopen a stopped session and restore its selected effort before sending.
        if (reopening) {
          await reopenWithChoices(id);
          showPrompt();
        }
        await api.prompt(
          id,
          text,
          attachments.map((a) => a.wire),
        );
        return null;
      } catch (err) {
        const message = String(err);
        set((s) => {
          const v = s.sessions[id];
          if (!v) return s;
          return {
            sessions: {
              ...s.sessions,
              [id]: {
                ...v,
                startingPrompt: undefined,
                transcript: endTurn(v.startingPrompt ? beginTurn(v.transcript, text, previews, at) : v.transcript, null, null, message),
                lastError: message,
              },
            },
          };
        });
        return message;
      }
    },

    cancel: async (id) => {
      const alreadyDeferred = deferredSteering.has(id);
      deferredSteering.add(id);
      try {
        await api.cancel(id);
      } catch (error) {
        if (!alreadyDeferred) deferredSteering.delete(id);
        throw error;
      }
    },

    cancelSubagent: async (parentId, subagentId) => {
      await api.cancelSubagent(parentId, subagentId);
    },

    respondPermission: async (id, permissionId, optionId) => {
      if (!get().sessions[id]?.permissions.some((permission) => permission.permissionId === permissionId)) return;
      await api.respondPermission(id, permissionId, optionId);
    },

    setCategory: async (id, category, value) => {
      const v = get().sessions[id];
      // If not running, remember it and apply right after the next start (and persist model/effort to SQLite)
      if (v && !RUNNING.includes(v.record.status)) {
        set((s) => {
          const cur = s.sessions[id];
          if (!cur) return s;
          const record = category === "model" ? { ...cur.record, model: value } : category === "thought_level" ? { ...cur.record, effort: value } : cur.record;
          return {
            sessions: {
              ...s.sessions,
              [id]: { ...cur, record, pending: { ...cur.pending, [category]: value } },
            },
          };
        });
        if (category === "thought_level") rememberEffort(v.record, value, true);
        if (category === "model" || category === "thought_level") {
          await api.setByCategory(id, category, value).catch(() => {});
        }
        return;
      }
      try {
        await api.setByCategory(id, category, value);
      } catch (e) {
        // A model id typed in by hand may be one the agent does not run: say so in the transcript
        if (category !== "model") throw e;
        const error = String(e).replace(/^Error: /, "");
        set((s) => {
          const view = s.sessions[id];
          return view
            ? {
                sessions: {
                  ...s.sessions,
                  [id]: { ...view, transcript: addNotice(view.transcript, t("store.modelSwitchFailed", { model: value, error }), "warning") },
                },
              }
            : s;
        });
        return;
      }
      if (category === "thought_level" && v) rememberEffort(v.record, value, true);
    },

    loadWorkflows: async (sessionId) => {
      const list = await api.workflows(sessionId).catch(() => []);
      if (!list.length) return;
      set((s) => {
        const workflows = { ...s.workflows };
        for (const w of list) workflows[w.id] = mergeWorkflow(workflows[w.id], w);
        return { workflows, workflowsBySession: indexWorkflows(s.workflowsBySession, list) };
      });
    },
    setApprovalMode: async (id, mode) => {
      set((s) => ({ approvalModes: { ...s.approvalModes, [id]: mode } }));
      try {
        await api.setApprovalMode(id, mode);
      } catch {
        const current = await api.getApprovalMode(id).catch(() => "ask" as const);
        set((s) => ({ approvalModes: { ...s.approvalModes, [id]: current } }));
      }
    },

    reopen: reopenWithChoices,

    renameSession: async (id, title) => {
      const t = title.trim();
      if (!t) return;
      await api.renameSession(id, t);
      set((s) => (s.sessions[id] ? { sessions: { ...s.sessions, [id]: { ...s.sessions[id], record: { ...s.sessions[id].record, title: t } } } } : s));
    },

    stopSession: async (id) => {
      await api.closeSession(id);
    },

    suspendSession: async (id) => {
      await api.suspendSession(id);
    },

    restartSession: async (id) => {
      await api.restartSession(id);
    },

    handoffs: {},

    writeHandoff: async (id) => {
      if (id in get().handoffs) return;
      set((s) => ({ handoffs: { ...s.handoffs, [id]: null } }));
      try {
        const note = await api.writeHandoff(id);
        set((s) => (id in s.handoffs ? { handoffs: { ...s.handoffs, [id]: note } } : s));
      } catch (e) {
        // Cancelled by the person: nothing to tell
        if (!(id in get().handoffs)) return;
        get().dropHandoff(id);
        throw e;
      }
    },

    dropHandoff: (id) => set((s) => ({ handoffs: withoutKeys(s.handoffs, new Set([id])) })),

    resetContext: async (id, handoff) => {
      try {
        await api.resetContext(id, handoff?.trim() || null);
        get().dropHandoff(id);
      } finally {
        // Also when the agent did not come back: the reset itself may have been made
        await reloadTranscript(id, false);
      }
    },

    showEarlier: (id) => reloadTranscript(id, true),

    switchToSession: async (id) => {
      const s = get();
      const shape = shapeOf(s);
      const here = shownTabs(shape);
      const listed = s.sessions[id] && isListed(s.sessions[id]);
      if (listed && !here.includes(id)) {
        const elsewhere = viewWith(s.viewTabs, id);
        if (here.length === 0 && !elsewhere) {
          // Nothing on screen to disturb: the way it was when its view was closed
          const current = s.viewTabs.find((v) => !v.view);
          set(changeView(s, current?.id ?? null, lastLayout(s, id)));
          set((st) => ({ sessionLayouts: withoutKeys(st.sessionLayouts, new Set(viewSessions(shapeOf(st)))) }));
          afterViewChange();
        } else if (elsewhere && !s.panes[s.focusedPane] && here.length > 0) {
          // An empty pane beside others was split off to be filled, so the session comes here
          const slot = s.focusedPane;
          const { tabs } = lift(id);
          set((st) => placeTab(st, id, slot) ?? st);
          follow(id, tabs);
        }
      }
      return get().openInPane(id);
    },

    openInNewView: async (id) => {
      const s = get();
      if (!s.sessions[id]) return;
      const away = viewWith(s.viewTabs, id);
      const home = away?.view ?? shapeOf(s);
      if (!shownTabs(home).includes(id)) {
        set(changeView(s, null, lastLayout(s, id)));
        set((st) => ({ sessionLayouts: withoutKeys(st.sessionLayouts, new Set(viewSessions(shapeOf(st)))) }));
      } else if (viewSessions(home).length > 1) {
        const { tabs, pages } = lift(id);
        set(changeView(get(), null, { ...asSaved(singleView([id, ...tabs])), pages }));
      } else if (away) {
        // A view of its own already
        get().showView(away.id);
      }
      afterViewChange();
      return get().openInPane(id);
    },

    openEmptyView: () => {
      set({ profilesView: null, settingsView: null, pluginsView: false });
      if (openTabs(get()).length > 0) set((s) => changeView(s, null, asSaved(singleView([]))));
      afterViewChange();
    },

    showView: (viewId) => {
      const s = get();
      const view = s.viewTabs.find((v) => v.id === viewId)?.view;
      if (!view) return;
      set(changeView(s, viewId, view));
      afterViewChange();
    },

    closeView: (viewId) => {
      const s = get();
      const at = s.viewTabs.findIndex((v) => v.id === viewId);
      if (at < 0) return;
      if (!s.viewTabs[at].view) {
        const next = s.viewTabs[at + 1] ?? s.viewTabs[at - 1];
        if (next) get().showView(next.id);
        else {
          // The only one: an empty view takes over
          if (openTabs(s).length === 0) return;
          set(changeView(s, null, asSaved(singleView([]))));
        }
      }
      set((st) => {
        const closed = st.viewTabs.find((v) => v.id === viewId)?.view;
        const viewTabs = st.viewTabs.filter((v) => v.id !== viewId);
        if (!closed) return { viewTabs };
        const kept = Object.fromEntries(viewSessions(closed).map((id) => [id, closed]));
        // A new session with something typed, or already starting, is not lost: "New session" brings it back
        const done = shownTabs(closed).filter((id) => isDraft(id) && !st.drafts[id]?.busy && !hasComposerDraft(id));
        return { viewTabs, sessionLayouts: trimSaved({ ...st.sessionLayouts, ...kept }), ...withoutTabResources(st, done) };
      });
      evictInactiveTranscripts();
    },
    closeOtherViews: (viewId) => {
      get().showView(viewId);
      for (const v of get().viewTabs) if (v.id !== viewId) get().closeView(v.id);
    },
    renameView: (viewId, name) => set((s) => ({ viewTabs: s.viewTabs.map((v) => (v.id === viewId ? { ...v, name: name.trim() || undefined } : v)) })),

    moveView: (viewId, before) => set((s) => ({ viewTabs: placeView(s.viewTabs, viewId, before) })),

    moveToView: (id, viewId) => {
      const s = get();
      if (!s.viewTabs.some((v) => v.id === viewId && v.view)) return;
      if (viewWith(s.viewTabs, id)?.id === viewId) return get().showView(viewId);
      const { tabs } = lift(id);
      get().showView(viewId);
      const next = placeTab(get(), id, get().focusedPane, "right");
      if (next) set(next);
      follow(id, tabs);
      void loadSession(id).catch(console.error);
    },

    noteRecentFile: (path, session) => {
      const recentFiles = addRecentFile(get().recentFiles, { path, session, at: Date.now() });
      set({ recentFiles });
      try {
        localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(recentFiles));
      } catch {
        // Unavailable storage: the list lasts until the app quits
      }
    },

    queueTask: async (draftId, prompt) => {
      const d = get().drafts[draftId];
      if (!d?.profile || d.chat || !prompt.trim()) return;
      const task: QueuedTask = {
        id: crypto.randomUUID(),
        profile: d.profile,
        repo: d.repo,
        worktree: d.worktree,
        prompt,
        title: prompt.trim().split("\n")[0].slice(0, 40),
        created_at: Date.now(),
      };
      const tasks = [...get().tasks, task];
      await api.saveTasks(tasks);
      set({ tasks });
      void get().pumpTasks();
    },

    cancelTask: async (id) => {
      const tasks = get().tasks.filter((t) => t.id !== id);
      await api.saveTasks(tasks);
      set({ tasks });
    },

    startTaskNow: async (id) => {
      const task = get().tasks.find((t) => t.id === id);
      if (task) await runTask(task);
    },

    pumpTasks: async () => {
      // The computer that holds the tasks starts them; two windows doing so would start each twice
      if (pumping || linkedPc) return;
      pumping = true;
      try {
        for (;;) {
          const s = get();
          const limit = s.settings.max_parallel ?? 2;
          const busy = Object.values(s.sessions).filter((v) => !v.record.side_of && BUSY.includes(v.record.status)).length;
          const next = s.tasks.find((t) => !t.error);
          if (!next || busy + starting >= limit) break;
          await runTask(next);
        }
      } finally {
        pumping = false;
      }
    },

    loadRepoNames: async () => {
      const repos = await api.listRepos().catch(() => []);
      set({ repoNames: Object.fromEntries(repos.filter((r) => r.settings.name).map((r) => [r.path, r.settings.name])) });
    },

    renameRepoGroup: async (path, name) => {
      await api.renameRepo(path, name);
      set((s) => {
        const repoNames = { ...s.repoNames };
        if (name.trim()) repoNames[path] = name.trim();
        else delete repoNames[path];
        return { repoNames };
      });
    },

    trashSession: async (id) => {
      const rec = await api.trashSession(id);
      for (const pane of [
        id,
        gitPaneOf(id),
        diffPaneOf(id),
        diffPaneOf(id, "session"),
        filesPaneOf(id),
        ...openTabs(get()).filter((tab) => (isTerminal(tab) && terminalSessionOf(tab) === id) || subagentTargetOf(tab)?.parentId === id),
      ]) {
        const slot = paneOf(get(), pane);
        if (slot !== undefined) get().closeTab(slot, pane);
      }
      loadedSessionOrder.delete(id);
      set((s) => {
        const cur = s.sessions[id];
        if (!cur) return s;
        const patch: Partial<State> = {
          sessions: { ...s.sessions, [id]: { ...cur, record: rec, transcript: emptyTranscript(), historyLoaded: false } },
          sessionLayouts: withoutKeys(s.sessionLayouts, new Set([id])),
          viewTabs: withoutTabs(s.viewTabs, new Set([id])),
        };
        if (s.viewOwner === id) patch.viewOwner = null;
        if (s.find?.sessionId === id) patch.find = null;
        if (s.subagentsByParent[id]?.length) {
          const subagents = { ...s.subagents };
          const subagentsByParent = { ...s.subagentsByParent };
          for (const paneId of subagentsByParent[id]) delete subagents[paneId];
          delete subagentsByParent[id];
          patch.subagents = subagents;
          patch.subagentsByParent = subagentsByParent;
        }
        return patch;
      });
    },

    arrangeSessions: async (updates) => {
      const records = await Promise.all(updates.map((u) => api.arrangeSession(u.id, u.pinned, u.rank)));
      set((s) => {
        const sessions = { ...s.sessions };
        for (const rec of records) if (sessions[rec.id]) sessions[rec.id] = { ...sessions[rec.id], record: rec };
        return { sessions };
      });
    },

    restoreSession: async (id) => {
      const rec = await api.restoreSession(id);
      set((s) => (s.sessions[id] ? { sessions: { ...s.sessions, [id]: { ...s.sessions[id], record: rec } } } : s));
    },

    emptyTrash: async (removeWorktree) => {
      const { deleted, kept } = await api.emptyTrash(removeWorktree);
      forgetSessions(deleted);
      return kept;
    },

    removeSession: async (id, removeWorktree) => {
      const kept = await api.deleteSession(id, removeWorktree);
      forgetSessions([id]);
      for (const pane of [
        id,
        gitPaneOf(id),
        diffPaneOf(id),
        diffPaneOf(id, "session"),
        filesPaneOf(id),
        ...openTabs(get()).filter((tab) => (isTerminal(tab) && terminalSessionOf(tab) === id) || subagentTargetOf(tab)?.parentId === id),
      ]) {
        const slot = paneOf(get(), pane);
        if (slot !== undefined) get().closeTab(slot, pane);
      }
      return kept;
    },
  };
});

// ---- the task queue

const BUSY: SessionStatus[] = ["starting", "working", "awaiting_permission", "stalled"];
/** One pump at a time; tasks being started count as busy until their session reports a state */
let pumping = false;
let starting = 0;

/** Take a task off the queue and start it as a session (in the sidebar; no pane is taken) */
async function runTask(queued: QueuedTask) {
  const task = { ...queued, error: null };
  const store = useStore.getState();
  const tasks = store.tasks.filter((t) => t.id !== task.id);
  useStore.setState({ tasks });
  await api.saveTasks(tasks).catch(() => {});
  starting += 1;
  try {
    const rec = await api.startSession({
      profile: task.profile,
      repo: task.repo,
      title: task.title || t("store.newSessionTitle"),
      worktree: task.worktree,
      branch: { hint: task.prompt },
    });
    useStore.setState((s) => ({
      sessions: { ...s.sessions, [rec.id]: s.sessions[rec.id] ? { ...s.sessions[rec.id], record: rec } : { ...newView(rec), historyLoaded: true } },
    }));
    await applyStartingChoices(rec);
    const error = await useStore.getState().sendPrompt(rec.id, task.prompt);
    if (error) throw Error(error);
  } catch (e) {
    // Back at the head of the queue with the reason, waiting to be started again by hand
    const back = [{ ...task, error: String(e).slice(0, 500) }, ...useStore.getState().tasks];
    useStore.setState({ tasks: back });
    await api.saveTasks(back).catch(() => {});
  } finally {
    starting -= 1;
  }
}

/** Remove one key from each id in `ids`, copying the map only when something goes */
function withoutKeys<T>(map: Record<string, T>, ids: ReadonlySet<string>): Record<string, T> {
  let next = map;
  for (const id of ids) {
    if (!(id in next)) continue;
    if (next === map) next = { ...map };
    delete next[id];
  }
  return next;
}

/**
 * What the store keeps for sessions that were deleted for good, taken out: their views and every per-session map.
 * The side chats and reviewers the engine deleted with them go too. `removed` lists every id that went
 */
function withoutSessions(s: State, ids: readonly string[]): { patch: Partial<State>; removed: string[] } {
  const removed = new Set(ids);
  for (const id of ids) {
    const side = s.sideChats[id]?.id;
    if (side) removed.add(side);
  }
  for (const view of Object.values(s.sessions)) {
    if (view.record.side_of && removed.has(view.record.side_of)) removed.add(view.record.id);
  }
  let subagents = s.subagents;
  for (const id of removed) {
    for (const paneId of s.subagentsByParent[id] ?? []) {
      if (subagents === s.subagents) subagents = { ...s.subagents };
      delete subagents[paneId];
    }
  }
  let workflows = s.workflows;
  for (const id of removed) {
    for (const wid of s.workflowsBySession[id] ?? []) {
      if (workflows === s.workflows) workflows = { ...s.workflows };
      delete workflows[wid];
    }
  }
  let sideChats = withoutKeys(s.sideChats, removed);
  for (const [mainId, side] of Object.entries(sideChats)) {
    if (!side.id || !removed.has(side.id)) continue;
    if (sideChats === s.sideChats) sideChats = { ...s.sideChats };
    delete sideChats[mainId];
  }
  dropComposerDrafts(removed);
  const patch: Partial<State> = {
    sessions: withoutKeys(s.sessions, removed),
    subagents,
    subagentsByParent: withoutKeys(s.subagentsByParent, removed),
    workflows,
    workflowsBySession: withoutKeys(s.workflowsBySession, removed),
    sideChats,
    sideQuotes: withoutKeys(s.sideQuotes, removed),
    sidePanels: withoutKeys(s.sidePanels, removed),
    fileTargets: withoutKeys(s.fileTargets, removed),
    sessionLayouts: withoutKeys(s.sessionLayouts, removed),
    viewTabs: withoutTabs(s.viewTabs, removed),
    ...(s.viewOwner && removed.has(s.viewOwner) ? { viewOwner: null } : {}),
    unread: withoutKeys(s.unread, removed),
    readAttention: withoutKeys(s.readAttention, removed),
    approvalModes: withoutKeys(s.approvalModes, removed),
    queues: withoutKeys(s.queues, removed),
    resumes: withoutKeys(s.resumes, removed),
    mail: withoutKeys(s.mail, removed),
  };
  if (s.backgroundNotices.some((notice) => removed.has(notice.sessionId))) {
    patch.backgroundNotices = s.backgroundNotices.filter((notice) => !removed.has(notice.sessionId));
  }
  if (s.find && removed.has(s.find.sessionId)) patch.find = null;
  const effortSessions = withoutKeys(s.effort.sessions, removed);
  if (effortSessions !== s.effort.sessions) patch.effort = { ...s.effort, sessions: effortSessions };
  return { patch, removed: [...removed] };
}

/** Drop deleted sessions from the store and from the module's own per-session state */
function forgetSessions(ids: readonly string[]) {
  if (!ids.length) return;
  let removed: string[] = [];
  let effort: EffortPreferences | undefined;
  useStore.setState((s) => {
    const out = withoutSessions(s, ids);
    removed = out.removed;
    effort = out.patch.effort;
    return out.patch;
  });
  for (const id of removed) {
    loadedSessionOrder.delete(id);
    steeringRequests.delete(id);
    deferredSteering.delete(id);
    openingSideChats.delete(id);
    forgetGitStatus(id);
  }
  if (effort) {
    try {
      localStorage.setItem(EFFORT_KEY, JSON.stringify(effort));
    } catch {
      // Keep updated effort in memory even if localStorage is unavailable.
    }
  }
}

/** Maximum number of closed, inactive sessions whose transcripts remain cached in memory */
const MAX_LOADED_INACTIVE = 4;

/** Tracks recently loaded/accessed session ids from oldest to newest for transcript LRU eviction */
const loadedSessionOrder = new Set<string>();

function touchLoadedSession(id: string) {
  loadedSessionOrder.delete(id);
  loadedSessionOrder.add(id);
}

/** Release transcripts of oldest closed, inactive sessions above `limit` (reopened sessions reload from SQLite). */
export function evictInactiveTranscripts(limit = MAX_LOADED_INACTIVE) {
  useStore.setState((st) => {
    const keep = new Set<string>();
    for (const tab of openTabs(st)) {
      if (st.sessions[tab]) keep.add(tab);
      else if (isGit(tab)) keep.add(gitSessionOf(tab));
      else if (isDiff(tab)) keep.add(diffSessionOf(tab));
      else if (isFiles(tab)) keep.add(filesSessionOf(tab));
      else if (isTerminal(tab)) keep.add(terminalSessionOf(tab));
      else {
        const sub = subagentTargetOf(tab);
        if (sub) keep.add(sub.parentId);
      }
    }
    for (const [mainId, side] of Object.entries(st.sideChats)) {
      keep.add(mainId);
      if (side.id) keep.add(side.id);
    }
    // Mounted side panels belong to sessions in openTabs(st), already in `keep`. Off-screen views keep their panel
    // tab choice in `sidePanels` so returning restores it, but must not pin their transcripts in memory forever.
    if (st.find) keep.add(st.find.sessionId);

    const candidates: string[] = [];
    const seen = new Set<string>();
    const consider = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      const v = st.sessions[id];
      if (!v || !v.historyLoaded || keep.has(id)) return;
      if (BUSY.includes(v.record.status) || v.permissions.length > 0 || v.forms.length > 0 || v.sendingFirstPrompt || (st.queues[id]?.length ?? 0) > 0) return;
      // A running background task still needs its card, so that its result is shown and noticed when it ends
      if (v.transcript.backgroundTasks.some((task) => !isBackgroundTaskOutcome(task.state))) return;
      candidates.push(id);
    };
    // Any loaded session not tracked in loadedSessionOrder is considered oldest first
    for (const id of Object.keys(st.sessions)) {
      if (!loadedSessionOrder.has(id)) consider(id);
    }
    for (const id of loadedSessionOrder) consider(id);

    const excess = candidates.length - Math.max(0, limit);
    if (excess <= 0) return st;

    const sessions = { ...st.sessions };
    let subagents = st.subagents;
    let subagentsByParent = st.subagentsByParent;
    let subagentsCopied = false;
    for (let i = 0; i < excess; i++) {
      const id = candidates[i];
      loadedSessionOrder.delete(id);
      sessions[id] = { ...sessions[id], transcript: emptyTranscript(), historyLoaded: false, whole: false };
      if (subagentsByParent[id]?.length) {
        if (!subagentsCopied) {
          subagents = { ...st.subagents };
          subagentsByParent = { ...st.subagentsByParent };
          subagentsCopied = true;
        }
        for (const paneId of subagentsByParent[id]) delete subagents[paneId];
        delete subagentsByParent[id];
      }
    }
    // Finished workflow records of those sessions (they can be large) are read again when their card is shown
    let workflows = st.workflows;
    let workflowsBySession = st.workflowsBySession;
    for (let i = 0; i < excess; i++) {
      const id = candidates[i];
      const ids = st.workflowsBySession[id];
      if (!ids?.length) continue;
      const kept = ids.filter((wid) => {
        const status = st.workflows[wid]?.status;
        return status === "running" || status === "pending";
      });
      if (kept.length === ids.length) continue;
      if (workflows === st.workflows) {
        workflows = { ...st.workflows };
        workflowsBySession = { ...st.workflowsBySession };
      }
      for (const wid of ids) if (!kept.includes(wid)) delete workflows[wid];
      if (kept.length) workflowsBySession[id] = kept;
      else delete workflowsBySession[id];
    }
    const dropped = workflows === st.workflows ? {} : { workflows, workflowsBySession };
    return subagentsCopied ? { sessions, subagents, subagentsByParent, ...dropped } : { sessions, ...dropped };
  });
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
  const status = useStore.getState().sessions[id]?.record.status;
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
async function reloadTranscript(id: string, whole: boolean) {
  await sessionLoads.get(id)?.catch(() => {});
  const cur = useStore.getState().sessions[id];
  if (!cur) return;
  const restored = await restoreTranscript(id, whole);
  useStore.setState((s) => {
    const v = s.sessions[id];
    return v ? { sessions: { ...s.sessions, [id]: { ...v, transcript: restored.transcript, historyLoaded: true, whole } } } : s;
  });
}

export function loadSession(id: string): Promise<void> {
  const pending = sessionLoads.get(id);
  if (pending) return pending;
  const load = readSession(id).finally(() => sessionLoads.delete(id));
  sessionLoads.set(id, load);
  return load;
}

async function readSession(id: string) {
  const v = useStore.getState().sessions[id];
  if (!v) return;
  touchLoadedSession(id);
  // The log, the agent's details and the approval mode are read at the same time: each fills in its own part
  await Promise.all([readHistory(id, v), readInfo(id, v), readApprovalMode(id, v)]);
}

async function readHistory(id: string, v: SessionView) {
  if (!v.historyLoaded) {
    const restored = await restoreTranscript(id, !!v.whole);
    const commands = restored.commands;
    useStore.setState((st) => {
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
      const sessions = { ...st.sessions, [id]: { ...st.sessions[id], transcript, historyLoaded: true, commands } };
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
      useStore.setState((st) => {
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
    if (mode) useStore.setState((st) => (st.sessions[id] ? { approvalModes: { ...st.approvalModes, [id]: mode } } : st));
  }
}

// Coalesce layout saves so drag updates do not write synchronously on every frame.
let layoutSaveTimer: ReturnType<typeof setTimeout> | undefined;
function saveLayout() {
  if (layoutSaveTimer === undefined) return;
  clearTimeout(layoutSaveTimer);
  layoutSaveTimer = undefined;
  const st = useStore.getState();
  const { layout, focusedPane, sidebarOpen, sidebarWidth } = st;
  // Reuse the restoration filter so transient tabs never displace a saved conversation.
  const saved = restoreLayout(
    { panes: st.panes, paneTabs: st.paneTabs, layout, focusedPane, sidebarOpen, sidebarWidth },
    (id) => !!st.sessions[id] && isListed(st.sessions[id]),
  );
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(saved));
  } catch {
    // Failing to save doesn't affect behavior
  }
  try {
    const isSession = (id: string) => !!st.sessions[id] && isListed(st.sessions[id]);
    const owner = viewOwnerOf(shapeOf(st), st.previews, isSession);
    const live = captureView(shapeOf(st), owner ? st.sidePanels[owner] : null, st.previews, Date.now());
    localStorage.setItem(VIEW_TABS_KEY, serializeViews(st.viewTabs, live));
  } catch {
    // As above
  }
  try {
    localStorage.setItem(SESSION_LAYOUTS_KEY, serializeSaved(st.sessionLayouts));
  } catch {
    // As above
  }
}
if (typeof window !== "undefined") window.addEventListener("pagehide", saveLayout);

// A read attention notice comes back once its session leaves that status and returns to it (stopped with an error
// again, say): drop the mark when the status changes, or the session is gone. Saved so a restart keeps it
useStore.subscribe((st, prev) => {
  if (!st.ready || (st.records === prev.records && st.readAttention === prev.readAttention)) return;
  let readAttention = st.readAttention;
  for (const id in st.readAttention) {
    if (st.records[id]?.status !== st.readAttention[id].status) {
      if (readAttention === st.readAttention) readAttention = { ...st.readAttention };
      delete readAttention[id];
    }
  }
  if (readAttention !== st.readAttention) {
    useStore.setState({ readAttention });
    return;
  }
  if (st.readAttention === prev.readAttention) return;
  try {
    localStorage.setItem(READ_ATTENTION_KEY, JSON.stringify(st.readAttention));
  } catch {
    // Unavailable storage: the marks last until the app quits
  }
});

useStore.subscribe((st, prev) => {
  if (
    !st.ready ||
    (st.panes === prev.panes &&
      st.paneTabs === prev.paneTabs &&
      st.layout === prev.layout &&
      st.focusedPane === prev.focusedPane &&
      st.sidebarOpen === prev.sidebarOpen &&
      st.sidebarWidth === prev.sidebarWidth &&
      st.sessionLayouts === prev.sessionLayouts &&
      st.viewTabs === prev.viewTabs &&
      st.sidePanels === prev.sidePanels)
  )
    return;
  clearTimeout(layoutSaveTimer);
  layoutSaveTimer = setTimeout(saveLayout, 250);
});

/**
 * Profile a new session starts with: the one chosen in Settings, else the one used last, else the first profile with
 * its own name (falling back to any profile)
 */
export function defaultProfile(profiles: ProfileSummary[], setting: string | undefined, last = readLastProfile()): string | null {
  const has = (n: string | null | undefined) => !!n && profiles.some((p) => p.name === n);
  if (has(setting)) return setting!;
  if (has(last)) return last;
  return (profiles.find((p) => p.name !== p.agent) ?? profiles[0])?.name ?? null;
}

function readLastProfile(): string | null {
  try {
    return localStorage.getItem(LAST_PROFILE_KEY);
  } catch {
    return null;
  }
}

/**
 * Where the focus goes when a pane closes: it stays where it was, unless it was on the closed pane. Then it goes to the
 * neighbour that is left, the one before it in the layout (which takes its room), else the one after
 */
function focusAfterClose(before: LayoutNode, after: LayoutNode, closed: number, focused: number): number {
  const shown = leaves(after);
  if (focused !== closed && shown.includes(focused)) return focused;
  const order = leaves(before);
  const at = order.indexOf(closed);
  return [...order.slice(0, Math.max(at, 0)).reverse(), ...order.slice(at + 1)].find((i) => shown.includes(i)) ?? shown[0];
}

/** Put a tab in another's place, in whichever view that is */
const swapTab = (s: State, from: string, to: string) => ({ ...replaceTab(s, from, to), viewTabs: replaceInViews(s.viewTabs, from, to) });

const shapeOf = (s: State): ViewShape => ({ layout: s.layout, panes: s.panes, paneTabs: s.paneTabs, focusedPane: s.focusedPane });

const asSaved = (v: ViewShape): SessionLayout => ({ ...v, sidePanel: null, pages: {}, at: 0 });

/** The view a session was last in, without what is open elsewhere now; just the session when that is not known */
function lastLayout(s: State, id: string): SessionLayout {
  const mine = s.sessionLayouts[id];
  const taken = new Set([...viewSessions(shapeOf(s)), ...s.viewTabs.flatMap((v) => (v.view ? viewSessions(v.view) : []))]);
  const kept = mine && filterView(mine, (tab) => !taken.has(tab) && !taken.has(tabOwner(tab, mine.pages) ?? ""));
  return kept && shownTabs(kept).includes(id) ? { ...mine, ...kept } : asSaved(singleView([id]));
}

/** Take a session off the view it is in, to be placed elsewhere. Returns its companion tabs and the web pages of its view */
function lift(id: string) {
  const s = useStore.getState();
  const away = viewWith(s.viewTabs, id)?.view;
  const pages = away?.pages ?? {};
  const mine = shownTabs(away ?? shapeOf(s)).filter((tab) => tab === id || tabOwner(tab, { ...pages, ...s.previews }) === id);
  if (!away) {
    const rest = filterView(shapeOf(s), (tab) => !mine.includes(tab));
    useStore.setState({ ...rest, paneCount: leaves(rest.layout).length });
  }
  // The tabs of a view put away leave it once the session is on screen (see the subscription below)
  useStore.setState((st) => ({ previews: { ...pages, ...st.previews } }));
  return { tabs: mine.filter((tab) => tab !== id), pages };
}

/** Put a session's companions behind it, in its pane */
function follow(id: string, tabs: readonly string[]) {
  for (const tab of tabs) {
    useStore.setState((st) => {
      const slot = paneOf(st, id);
      return slot === undefined ? st : setTabs(st, slot, [...tabsAt(st, slot), tab], id);
    });
  }
}

/** Put the view on screen away and show `view` in its tab (`viewId`), or in a new tab after the current one (null) */
function changeView(s: State, viewId: string | null, view: SessionLayout): Partial<State> {
  const shape = shapeOf(s);
  const isSession = (id: string) => !!s.sessions[id] && isListed(s.sessions[id]);
  const previews = { ...s.previews };
  for (const [page, p] of Object.entries(view.pages ?? {})) previews[page] ??= p;
  const next = filterView(view, (tab) => {
    if (isDraft(tab)) return !!s.drafts[tab];
    if (isPreview(tab)) return !!previews[tab];
    if (isArtifact(tab)) return !!s.artifacts[tab];
    if (isSubagent(tab)) return !!s.subagents[tab];
    const owner = tabOwner(tab, previews, isSession);
    return owner === null || isSession(owner);
  });
  const left = viewOwnerOf(shape, s.previews, isSession);
  const away = shownTabs(shape).length ? captureView(shape, left ? s.sidePanels[left] : null, s.previews, Date.now()) : null;
  const viewTabs = s.viewTabs.flatMap((tab): ViewTab[] => {
    const here = tab.id === viewId ? [{ ...tab, view: null }] : [];
    // Another view, or the one on screen making way for a new layout in its own tab
    if (tab.view || here.length) return here.length ? here : [tab];
    // An empty view is not worth a tab
    const old = away ? [{ ...tab, view: away }] : [];
    return viewId === null ? [...old, { id: newViewId(), view: null }] : old;
  });
  const owner = viewOwnerOf(next, previews, isSession);
  const filePages = { ...s.filePages };
  for (const tab of shownTabs(next)) if (isFile(tab)) filePages[tab] ??= { path: filePathOf(tab), navSeq: 0 };
  return {
    layout: next.layout,
    panes: next.panes,
    paneTabs: next.paneTabs,
    focusedPane: next.focusedPane,
    paneCount: leaves(next.layout).length,
    viewTabs,
    viewOwner: owner,
    previews,
    filePages,
    sidePanels: owner && view.sidePanel && !s.sidePanels[owner] ? { ...s.sidePanels, [owner]: view.sidePanel } : s.sidePanels,
  };
}

/** Load what a view that just came on screen shows, and let go of what it left */
function afterViewChange() {
  const s = useStore.getState();
  for (const tab of visibleSessions(s)) {
    if (!tab) continue;
    markTabRead(s, tab);
    if (s.sessions[tab]) void loadSession(tab).catch(console.error);
  }
  evictInactiveTranscripts();
  s.focusPaneInput(s.focusedPane);
}

// A tab is in one view at a time: opening it on screen takes it out of the views put away
useStore.subscribe((st, prev) => {
  if (st.panes === prev.panes && st.paneTabs === prev.paneTabs && st.layout === prev.layout) return;
  const viewTabs = withoutTabs(st.viewTabs, new Set(openTabs(st)));
  if (viewTabs !== st.viewTabs) useStore.setState({ viewTabs });
});

function withoutTabResources(s: State, ids: readonly string[]) {
  const drafts = { ...s.drafts };
  const previews = { ...s.previews };
  const artifacts = { ...s.artifacts };
  const filePages = { ...s.filePages };
  for (const id of ids) {
    if (isDraft(id)) {
      delete drafts[id];
      dropComposerDrafts([id]);
    }
    if (isPreview(id)) delete previews[id];
    if (isArtifact(id)) delete artifacts[id];
    if (isFile(id)) delete filePages[id];
  }
  return { drafts, previews, artifacts, filePages };
}

function markTabRead(s: State, id: string) {
  const notification = s.unread[id];
  if (notification) s.markNotificationsRead([{ kind: "turn", sessionId: id, at: notification.at }]);
}

/** Tabs can be open in the background. Only selected tabs are visible on screen. */
export const openTabs = (s: PaneTabs & { layout: LayoutNode }) => leaves(s.layout).flatMap((slot) => tabsAt(s, slot));
export const leavesShowing = (s: { panes: (string | null)[]; layout: LayoutNode }, id: string) => leaves(s.layout).some((i) => s.panes[i] === id);
export const visibleSessions = (s: { panes: (string | null)[]; layout: LayoutNode }) => leaves(s.layout).map((i) => s.panes[i]);
