// What can be done with a session besides talking to its agent: name it, keep it at the top, put it away. The same from
// the list and from its own page
import { Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { createContext, useCallback, useContext, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { OnComputer, useSend } from "./computers";
import { type FeedSummary, operates, type RemoteSession } from "./feed";
import { note, tell } from "./notes";
import { isRunning } from "./status";
import { Sheet, SheetButtons, SheetRow } from "./ui";

const Manages = createContext(false);
/** Whether this phone may do so here. A computer with a version from before 0.33 has no way to ask it */
export const useManages = () => useContext(Manages);

/** What is inside is about this computer */
export function About({ computer, feed, children }: { computer: string; feed: FeedSummary | undefined; children: React.ReactNode }) {
  return (
    <OnComputer value={computer}>
      <Manages value={operates(feed?.access) && feed?.version != null}>{children}</Manages>
    </OnComputer>
  );
}

export function useManage() {
  const t = useT();
  const send = useSend();
  const rename = useCallback((s: RemoteSession, title: string) => send.session(s.id, { act: "rename", title }).then(tell), [send]);
  const pin = useCallback((s: RemoteSession) => void send.session(s.id, { act: "pin", on: !s.pinned_at }).then(tell), [send]);
  /** Whether it went */
  const trash = useCallback(
    async (s: RemoteSession) => {
      const failure = await send.session(s.id, { act: "trash" });
      if (failure) tell(failure);
      else note(t("remote.trashed", { title: s.title }), () => void send.session(s.id, { act: "restore" }).then(tell));
      return !failure;
    },
    [send, t],
  );
  return { rename, pin, trash };
}

type Step = "menu" | "rename" | "trash";
export interface Managing {
  session: RemoteSession;
  step: Step;
}

interface RowsProps {
  session: RemoteSession;
  onStep: (step: Step) => void;
  /** Nothing more to ask */
  onDone: () => void;
  onGone?: () => void;
}

/** The rows, for a sheet that has more than them */
export function ManageRows({ session, onStep, onDone, onGone }: RowsProps) {
  const t = useT();
  const { pin, trash } = useManage();
  const icon = "size-[18px] shrink-0";
  return (
    <>
      <SheetRow icon={<Pencil className={icon} aria-hidden />} label={t("sessionMenu.rename")} onClick={() => onStep("rename")} />
      <SheetRow
        icon={session.pinned_at ? <PinOff className={icon} aria-hidden /> : <Pin className={icon} aria-hidden />}
        label={t(session.pinned_at ? "sessionMenu.unpin" : "sessionMenu.pin")}
        onClick={() => {
          pin(session);
          onDone();
        }}
      />
      <SheetRow
        danger
        icon={<Trash2 className={icon} aria-hidden />}
        label={t("sessionMenu.delete")}
        onClick={() => {
          // It can be taken back, but its agent's work cannot
          if (isRunning(session.status)) return onStep("trash");
          void trash(session).then((gone) => gone && onGone?.());
          onDone();
        }}
      />
    </>
  );
}

/** The menu of a session, and what it asks before it is done. `onGone`: it is in the trash now */
export function ManageSheet({ managing, onChange, onGone }: { managing: Managing | null; onChange: (next: Managing | null) => void; onGone?: () => void }) {
  const t = useT();
  // What it shows while it leaves
  const last = useRef(managing);
  if (managing) last.current = managing;
  const shown = last.current;
  const close = () => onChange(null);
  if (!shown) return null;
  const { session, step } = shown;
  return (
    <Sheet title={step === "rename" ? t("sessionMenu.rename") : session.title} open={!!managing} onClose={close}>
      {step === "menu" ? (
        <ManageRows session={session} onStep={(next) => onChange({ session, step: next })} onDone={close} onGone={onGone} />
      ) : step === "rename" ? (
        <Rename key={session.id} session={session} onDone={close} />
      ) : (
        <PutAway session={session} onCancel={close} onGone={() => (close(), onGone?.())} />
      )}
    </Sheet>
  );
}

function Rename({ session, onDone }: { session: RemoteSession; onDone: () => void }) {
  const t = useT();
  const { rename } = useManage();
  const [name, setName] = useState(session.title);
  const ready = !!name.trim();
  return (
    <form
      className="px-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        if (name.trim() !== session.title) void rename(session, name.trim());
        onDone();
      }}
    >
      <input
        autoFocus
        enterKeyHint="done"
        value={name}
        maxLength={200}
        onChange={(e) => setName(e.target.value)}
        onFocus={(e) => e.target.select()}
        aria-label={t("sessionMenu.rename")}
        className="h-12 w-full rounded-lg border border-input bg-transparent px-3 outline-none focus:border-ring"
      />
      <div className="-mx-2">
        <SheetButtons>
          <Button type="submit" disabled={!ready}>
            {t("remote.save")}
          </Button>
        </SheetButtons>
      </div>
    </form>
  );
}

function PutAway({ session, onCancel, onGone }: { session: RemoteSession; onCancel: () => void; onGone: () => void }) {
  const t = useT();
  const { trash } = useManage();
  const [busy, setBusy] = useState(false);
  return (
    <>
      <p className="px-2 leading-relaxed text-muted-foreground">{t("remote.trashRunning")}</p>
      <SheetButtons>
        <Button type="button" variant="outline" onClick={onCancel}>
          {t("sessionMenu.cancel")}
        </Button>
        <Button
          type="button"
          variant="destructive"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            const gone = await trash(session);
            setBusy(false);
            if (gone) onGone();
            else onCancel();
          }}
        >
          {t("sessionMenu.delete")}
        </Button>
      </SheetButtons>
    </>
  );
}
