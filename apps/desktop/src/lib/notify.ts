// System notifications, posted only while the app is in the background. Those that come within a moment of each other
// go out as one, so a workflow finishing many sessions does not flood Notification Center. A click opens the session
// (macOS); see src-tauri/src/notifications.rs
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import { t } from "@/i18n";
import { inTauri } from "./api";

interface Note {
  /** The session's title */
  title: string;
  body: string;
  /** The session a click opens */
  session?: string;
  /** Posted without a sound: something finished well and nothing waits on the person */
  quiet?: boolean;
}

/** How long to wait for more before posting */
const GATHER_MS = 1500;
/** Lines a combined notification lists before "and N more" */
const LISTED = 3;

let gathered: Note[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

export function notify(note: Note) {
  if (!inTauri || document.hasFocus()) return;
  gathered.push(note);
  timer ??= setTimeout(flush, GATHER_MS);
}

function flush() {
  const notes = gathered;
  gathered = [];
  timer = null;
  const one = combine(notes);
  if (one) void invoke("notify", { notice: one }).catch(() => {});
}

/** One notification for several: the count, then a line per session (the last ones folded into "and N more") */
export function combine(notes: Note[]): Note | null {
  if (notes.length <= 1) return notes[0] ?? null;
  const sessions = new Set(notes.map((n) => n.session ?? ""));
  const lines = notes.slice(0, LISTED).map((n) => t("store.notifyLine", { title: n.title, body: n.body }));
  if (notes.length > LISTED) lines.push(t("store.notifyMore", { count: notes.length - LISTED }));
  return {
    title: t("store.notifyMany", { count: notes.length }),
    body: lines.join("\n"),
    // A click opens the session when they are all about one; otherwise the newest
    session: sessions.size === 1 ? notes[0].session : notes[notes.length - 1].session,
    // One sound when any of them needs the person
    quiet: notes.every((n) => n.quiet),
  };
}

/** A notification was clicked: the session it is about, if any */
export function onNotificationOpened(handler: (session: string | null) => void): Promise<UnlistenFn> {
  if (!inTauri) return Promise.resolve(() => {});
  return listen<{ session: string | null }>("notification-opened", (msg) => handler(msg.payload.session));
}
