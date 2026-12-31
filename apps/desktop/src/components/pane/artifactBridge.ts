// The postMessage protocol between ArtifactPane and the Open Artifact page in its iframe. Messages come from page
// script, so every field is checked before use and anything malformed is dropped or replaced with a neutral value.

import type { Scheme } from "@/lib/theme";
import type { Lang } from "@/i18n";
import { isArtifactId } from "@/lib/urls";

const asObject = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const stringOr = <T>(v: unknown, fallback: T): string | T => (typeof v === "string" ? v : fallback);
const finiteOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const ARTIFACT_LANG: Record<Lang, string> = { ja: "ja", en: "en", zh: "zh-CN", es: "es", pt: "pt", fr: "fr", ko: "ko", ru: "ru" };

/** Append `?plyfold=1&lang=...` to local Open Artifact URLs for iframe rendering while keeping stored/external URLs clean. */
export function withPlyfoldParam(url: string, lang?: Lang): string {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("plyfold", "1");
    if (lang) parsed.searchParams.set("lang", ARTIFACT_LANG[lang]);
    return parsed.href;
  } catch {
    return url;
  }
}

interface ArtifactAction {
  id: string;
  label: string;
  disabled: boolean;
}

interface ArtifactLibraryItem {
  id: string;
  title: string;
  typeTitle: string;
}

interface ArtifactCommentsState {
  on: boolean;
  open: boolean;
  count: number;
  unread: boolean;
  ready: boolean;
}

interface ArtifactOwnerState {
  session: string;
  harness: string;
  harnessTitle: string;
  live: boolean;
}

export type ArtifactSaveState = "none" | "saving" | "reconnecting" | "unsaved" | "retry" | "readonly";

export interface ArtifactShellState {
  id: string;
  title: string;
  type: string;
  pageReady: boolean;
  typeTitle: string;
  root: string;
  bytes: number | null;
  pinned: boolean;
  readOnly: boolean;
  isTypeServer: boolean;
  canRename: boolean;
  canPin: boolean;
  canDuplicate: boolean;
  canDelete: boolean;
  canExport: boolean;
  canManageModels: boolean;
  shareOpen: boolean;
  shared: boolean;
  agentName: string;
  working: boolean;
  saveState: ArtifactSaveState;
  hasHistory: boolean;
  historyReady: boolean;
  comments: ArtifactCommentsState | null;
  actions: ArtifactAction[];
  owner: ArtifactOwnerState | null;
  library: ArtifactLibraryItem[] | null;
  libraryTotal: number | null;
}

type ArtifactMessage =
  | { kind: "home_hello" }
  | { kind: "shell_hello"; id?: string; title?: string; plyfoldChrome?: boolean }
  | { kind: "plyfold_state"; state: ArtifactShellState }
  | { kind: "open_artifact"; id: string; title?: string }
  | { kind: "close" }
  | { kind: "open_external"; url: string }
  | { kind: "open_session"; session: string }
  | { kind: "new_session"; prompt: string };

const SAVE_STATES = new Set<ArtifactSaveState>(["none", "saving", "reconnecting", "unsaved", "retry", "readonly"]);

function parseShellState(record: Record<string, unknown>): ArtifactShellState | null {
  if (typeof record.id !== "string" || !isArtifactId(record.id)) return null;
  const saveState =
    typeof record.saveState === "string" && SAVE_STATES.has(record.saveState as ArtifactSaveState) ? (record.saveState as ArtifactSaveState) : "none";

  const rawComments = asObject(record.comments);
  const comments: ArtifactCommentsState | null = rawComments
    ? {
        on: rawComments.on === true,
        open: rawComments.open === true,
        count: Math.max(0, finiteOrNull(rawComments.count) ?? 0),
        unread: rawComments.unread === true,
        ready: rawComments.ready === true,
      }
    : null;

  const actions: ArtifactAction[] = Array.isArray(record.actions)
    ? record.actions.flatMap((entry) => {
        const item = asObject(entry);
        if (!item) return [];
        if (typeof item.id !== "string" || typeof item.label !== "string") return [];
        return [{ id: item.id, label: item.label, disabled: item.disabled === true }];
      })
    : [];

  const rawOwner = asObject(record.owner);
  const owner: ArtifactOwnerState | null =
    rawOwner && typeof rawOwner.session === "string" && rawOwner.session.length > 0
      ? {
          session: rawOwner.session,
          harness: stringOr(rawOwner.harness, ""),
          harnessTitle: stringOr(rawOwner.harnessTitle, stringOr(rawOwner.harness, "")),
          live: rawOwner.live === true,
        }
      : null;

  const library: ArtifactLibraryItem[] | null = Array.isArray(record.library)
    ? record.library.flatMap((entry) => {
        const item = asObject(entry);
        if (!item) return [];
        if (typeof item.id !== "string" || !isArtifactId(item.id)) return [];
        return [{ id: item.id, title: stringOr(item.title, item.id), typeTitle: stringOr(item.typeTitle, "") }];
      })
    : null;

  return {
    id: record.id,
    title: stringOr(record.title, ""),
    type: stringOr(record.type, ""),
    pageReady: record.pageReady === true,
    typeTitle: stringOr(record.typeTitle, ""),
    root: stringOr(record.root, ""),
    bytes: finiteOrNull(record.bytes),
    pinned: record.pinned === true,
    readOnly: record.readOnly === true,
    isTypeServer: record.isTypeServer === true,
    canRename: record.canRename === true,
    canPin: record.canPin === true,
    canDuplicate: record.canDuplicate === true,
    canDelete: record.canDelete === true,
    canExport: record.canExport === true,
    canManageModels: record.canManageModels === true,
    shareOpen: record.shareOpen === true,
    shared: record.shared === true,
    agentName: typeof record.agentName === "string" && record.agentName.trim() ? record.agentName.trim() : "Agent",
    working: record.working === true,
    saveState,
    hasHistory: record.hasHistory === true,
    historyReady: record.historyReady === true,
    comments,
    actions,
    owner,
    library,
    libraryTotal: finiteOrNull(record.libraryTotal),
  };
}

export function parseArtifactMessage(data: unknown): ArtifactMessage | null {
  const record = asObject(data);
  if (!record) return null;
  switch (record.openArtifacts) {
    case "home_hello":
      return { kind: "home_hello" };
    case "shell_hello":
      return {
        kind: "shell_hello",
        id: typeof record.id === "string" && isArtifactId(record.id) ? record.id : undefined,
        title: stringOr(record.title, undefined),
        ...(typeof record.plyfoldChrome === "boolean" ? { plyfoldChrome: record.plyfoldChrome } : {}),
      };
    case "plyfold_state": {
      const state = parseShellState(record);
      return state ? { kind: "plyfold_state", state } : null;
    }
    case "open_artifact":
      return typeof record.id === "string" && isArtifactId(record.id)
        ? { kind: "open_artifact", id: record.id, title: stringOr(record.title, undefined) }
        : null;
    case "close":
      return { kind: "close" };
    case "open_external":
      return typeof record.url === "string" && /^https?:\/\//i.test(record.url) ? { kind: "open_external", url: record.url } : null;
    case "open_session":
      return typeof record.session === "string" && record.session.length > 0 ? { kind: "open_session", session: record.session } : null;
    case "new_session":
      return { kind: "new_session", prompt: stringOr(record.prompt, "") };
    default:
      return null;
  }
}

export function buildHostHello(unifiedToolbar: boolean, scheme: Scheme) {
  return {
    openArtifacts: "host_hello" as const,
    harness: "plyfold",
    protocol: 1,
    theme: { scheme },
    caps: { toolbar: unifiedToolbar, artifacts: true },
  };
}
