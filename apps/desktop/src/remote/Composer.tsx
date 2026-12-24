import { ArrowUp, Square } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import type { RemoteSession } from "./feed";
import { send, type Failure } from "./send";

const RUNNING = new Set(["working", "awaiting_permission", "stalled"]);

// A phone drops a page it has not shown for a while, and the draft with it
const draftKey = (session: string) => `plyfold.draft.${session}`;

export function Composer({ session, onFailure, onSent }: { session: RemoteSession; onFailure: (failure: Failure | null) => void; onSent: () => void }) {
  const t = useT();
  const [text, setText] = useState(() => localStorage.getItem(draftKey(session.id)) ?? "");
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  // Stays the same while the same text is tried again, so the computer can tell it is one message
  const id = useRef<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [text]);
  const change = (next: string) => {
    id.current = null;
    setText(next);
    if (next) localStorage.setItem(draftKey(session.id), next);
    else localStorage.removeItem(draftKey(session.id));
  };
  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    id.current ??= crypto.randomUUID();
    const failure = await send.prompt(session.id, id.current, text);
    setBusy(false);
    onFailure(failure);
    if (failure) return;
    change("");
    onSent();
  };
  return (
    <form
      className="flex shrink-0 items-end gap-2 border-t px-4 pt-2 pb-[calc(var(--home)+0.5rem)]"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <textarea
        ref={box}
        rows={1}
        value={text}
        readOnly={busy}
        aria-label={t("remote.message")}
        placeholder={t("remote.message")}
        onChange={(e) => change(e.target.value)}
        className="max-h-40 min-h-11 min-w-0 grow resize-none rounded-md border border-input bg-transparent px-3 py-2.5 leading-normal"
      />
      {RUNNING.has(session.status) && (
        <button
          type="button"
          aria-label={t("remote.stop")}
          disabled={stopping}
          onClick={() => {
            setStopping(true);
            void send.stop(session.id).then((failure) => {
              setStopping(false);
              onFailure(failure);
            });
          }}
          className="grid size-11 shrink-0 place-items-center rounded-md border disabled:opacity-50"
        >
          <Square className="size-4" aria-hidden />
        </button>
      )}
      <button
        type="submit"
        aria-label={t("remote.send")}
        disabled={!text.trim() || busy}
        className="grid size-11 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground disabled:opacity-50"
      >
        <ArrowUp className="size-5" aria-hidden />
      </button>
    </form>
  );
}
