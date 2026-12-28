// What is typed in each input and not sent yet: a session's composer (by session id) and a new session's draft (by its
// draft id). Kept while the input is hidden (another tab, a closed pane) and, for sessions, across restarts.

import type { Attached } from "@/lib/attachments";
import type { SessionRecipient } from "@/lib/sessionAddress";

export interface ComposerDraft {
  text: string;
  recipients?: SessionRecipient[];
  attachments?: Attached[];
  /** What the message replies to */
  quote?: string;
}

const KEY = "plyfold.composerDrafts";
/** Saved inputs above this size drop their attachments from storage (they stay in memory until the app quits) */
const MAX_STORED = 2_000_000;
/** An attachment larger than this (a pasted image) is not stored */
const MAX_STORED_ATTACHMENT = 64_000;

const empty = (d: ComposerDraft) => !d.text.trim() && !d.recipients?.length && !d.attachments?.length && !d.quote;

function load(): Map<string, ComposerDraft> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return new Map();
    // New-session drafts do not come back after a restart (their panes open empty), so neither do their inputs
    return new Map(Object.entries(v as Record<string, ComposerDraft>).filter(([scope, d]) => !scope.startsWith("draft:") && typeof d?.text === "string"));
  } catch {
    return new Map();
  }
}

const drafts = load();
const attachmentFitsCache = new WeakMap<Attached, boolean>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function attachmentFits(a: Attached): boolean {
  const cached = attachmentFitsCache.get(a);
  if (cached !== undefined) return cached;
  const fits = JSON.stringify(a).length <= MAX_STORED_ATTACHMENT;
  attachmentFitsCache.set(a, fits);
  return fits;
}

function persist() {
  const out: Record<string, ComposerDraft> = {};
  for (const [scope, d] of drafts) {
    if (scope.startsWith("draft:")) continue;
    const attachments = d.attachments?.filter(attachmentFits);
    out[scope] = {
      text: d.text,
      ...(d.recipients?.length ? { recipients: d.recipients } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(d.quote ? { quote: d.quote } : {}),
    };
  }
  let json = JSON.stringify(out);
  if (json.length > MAX_STORED)
    json = JSON.stringify(Object.fromEntries(Object.entries(out).map(([k, d]) => [k, { text: d.text, recipients: d.recipients, quote: d.quote }])));
  try {
    localStorage.setItem(KEY, json);
  } catch {
    // Unavailable storage: inputs last until the app quits
  }
}

function schedule() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persist, 300);
}

if (typeof window !== "undefined")
  window.addEventListener("pagehide", () => {
    clearTimeout(saveTimer);
    persist();
  });

export function readComposerDraft(scope: string): ComposerDraft | undefined {
  return drafts.get(scope);
}

/** Remember an input; an empty one is forgotten */
export function saveComposerDraft(scope: string, draft: ComposerDraft) {
  const had = drafts.has(scope);
  if (empty(draft)) {
    if (!had) return;
    drafts.delete(scope);
  } else {
    drafts.set(scope, draft);
  }
  schedule();
}

/** Forget the inputs of sessions or drafts that are gone */
export function dropComposerDrafts(scopes: Iterable<string>) {
  let changed = false;
  for (const scope of scopes) changed = drafts.delete(scope) || changed;
  if (changed) schedule();
}

/** Forget Ultra Workflow follow-up inputs (`ultra:<sessionId>:<workflowId>`) belonging to deleted sessions */
export function dropUltraDraftsOf(sessionIds: ReadonlySet<string>) {
  if (sessionIds.size === 0) return;
  let changed = false;
  for (const scope of [...drafts.keys()]) {
    if (!scope.startsWith("ultra:")) continue;
    const rest = scope.slice("ultra:".length);
    const sep = rest.indexOf(":");
    if (sep > 0 && sessionIds.has(rest.slice(0, sep))) {
      drafts.delete(scope);
      changed = true;
    }
  }
  if (changed) schedule();
}

/** Something is typed or attached in this input */
export function hasComposerDraft(scope: string): boolean {
  const d = drafts.get(scope);
  return !!d && !empty(d);
}
