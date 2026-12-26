// The way to the app behind the window. In the main window that is this computer's Plyfold; in a linked computer's window
// (src-tauri/src/link.rs) it is the Plyfold over there, except for what only makes sense here, such as opening a link
import { Channel, invoke as call } from "@tauri-apps/api/core";
import { listen as hear, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";

export { Channel };

declare global {
  interface Window {
    __PLYFOLD_PC__?: { id: string; name: string };
  }
}

/** The linked computer this window is for. Null: the main window */
export const linkedPc = typeof window === "undefined" ? null : (window.__PLYFOLD_PC__ ?? null);

/** Commands of this computer in any window */
const HERE = new Set(["open_url"]);

/** Asked of the main window only: a linked window leaves them out without a word */
const SKIPPED = new Set(["notify", "set_attention_badge", "set_ui_lang", "refresh_window_theme", "take_opened_packages", "quit_answered", "quit_now"]);

/** They report on a channel while they run */
const STREAMS = new Set(["start_session", "start_chat", "adopt_cli_session", "start_shell", "start_terminal"]);

/** Events a linked window gets; every other one is about the main window */
const HEARD = new Set(["engine", "link", "pane-tab-shortcut", "view-shortcut"]);

type Args = Record<string, unknown>;

export function invoke<T>(cmd: string, args: Args = {}): Promise<T> {
  if (!linkedPc || HERE.has(cmd)) return call<T>(cmd, args);
  if (SKIPPED.has(cmd)) return Promise.resolve(undefined as T);
  if (!STREAMS.has(cmd)) return call<T>("link_invoke", { cmd, args });
  const plain = Object.fromEntries(Object.entries(args).filter(([, v]) => !(v instanceof Channel)));
  const output = Object.values(args).find((v) => v instanceof Channel);
  return call<T>("link_stream", { cmd, args: plain, output });
}

/** Ask this computer, whichever computer the window is for */
export const invokeHere = <T>(cmd: string, args: Args = {}) => call<T>(cmd, args);

export function listen<T>(event: string, handler: EventCallback<T>): Promise<UnlistenFn> {
  if (linkedPc && !HEARD.has(event)) return Promise.resolve(() => {});
  return hear<T>(event, handler);
}

/** Whether the linked computer answers, for the header */
let connected: boolean | null = null;
const watchers = new Set<() => void>();
export const linkConnected = () => connected;
export function watchLink(onChange: () => void): () => void {
  watchers.add(onChange);
  return () => watchers.delete(onChange);
}

let started = false;

/** Start the linked computer's events. What happened while the connection was gone is not sent again, so the page then
 * loads anew; layout and drafts are kept */
export async function startLink(): Promise<void> {
  if (started) return;
  started = true;
  await hear<boolean>("link", ({ payload }) => {
    if (payload && connected === false) return location.reload();
    connected = payload;
    watchers.forEach((w) => w());
  });
  await call("link_events");
}
