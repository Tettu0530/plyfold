import { ArrowUp, ImagePlus, Plus, SquareSlash, Square } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import type { Info, RemoteSession } from "./feed";
import { Options } from "./Options";
import { MAX_PHOTOS, PhotoInput, PhotoRow, usePhotos } from "./photos";
import { send, unsent, type Failure } from "./send";
import { isRunning } from "./status";
import { IconButton, Sheet, SheetRow } from "./ui";

// A phone drops a page it has not shown for a while, and the draft with it
export const draftKey = (session: string) => `plyfold.draft.${session}`;

export function Composer({
  session,
  info,
  onFailure,
  onSent,
}: {
  session: RemoteSession;
  info: Info | null;
  onFailure: (failure: Failure | null) => void;
  onSent: () => void;
}) {
  const t = useT();
  const [text, setText] = useState(() => localStorage.getItem(draftKey(session.id)) ?? "");
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sheet, setSheet] = useState<"add" | "commands" | null>(null);
  // Stays the same while the same text is tried again, so the computer can tell it is one message
  const id = useRef<string | null>(null);
  const photos = usePhotos(() => (id.current = null), unsent.get(session.id)?.photos);
  const box = useRef<HTMLTextAreaElement>(null);
  const files = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  const change = (next: string) => {
    id.current = null;
    setText(next);
    if (next) localStorage.setItem(draftKey(session.id), next);
    else localStorage.removeItem(draftKey(session.id));
  };
  const empty = !text.trim() && !photos.photos.length;
  const running = isRunning(session.status);
  const commands = info?.commands ?? [];
  const submit = async () => {
    if (empty || busy || photos.reading) return;
    setBusy(true);
    id.current ??= crypto.randomUUID();
    const failure = await send.prompt(session.id, id.current, text, photos.images);
    setBusy(false);
    onFailure(failure);
    if (failure) return;
    change("");
    photos.clear();
    unsent.delete(session.id);
    onSent();
  };
  const stop = async () => {
    setStopping(true);
    onFailure(await send.stop(session.id));
    setStopping(false);
  };
  return (
    <form
      className="shrink-0 px-3 pt-1 pb-[calc(var(--home)+0.5rem)]"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="flex flex-col rounded-xl border border-input bg-card focus-within:border-ring">
        <div className="px-3 pt-3 empty:hidden">
          <PhotoRow photos={photos} disabled={busy} />
        </div>
        <textarea
          ref={box}
          rows={1}
          value={text}
          readOnly={busy}
          aria-label={t("remote.message")}
          placeholder={t("remote.message")}
          onChange={(e) => change(e.target.value)}
          className="max-h-40 w-full resize-none bg-transparent px-3.5 pt-3 pb-1 leading-normal outline-none"
        />
        <div className="flex items-center gap-0.5 p-1">
          <IconButton Icon={Plus} label={t("remote.add")} disabled={busy} onClick={() => setSheet("add")} className="size-10 text-muted-foreground" />
          <div className="flex min-w-0 grow items-center overflow-x-auto [scrollbar-width:none]">{info && <Options info={info} onFailure={onFailure} />}</div>
          {running && (
            <IconButton
              Icon={Square}
              label={t("remote.stop")}
              disabled={stopping}
              onClick={() => void stop()}
              className="size-10 border"
              iconClassName="size-3.5 fill-current"
            />
          )}
          {(!running || !empty) && (
            <IconButton
              Icon={ArrowUp}
              type="submit"
              label={t("remote.send")}
              disabled={empty || busy || photos.reading}
              className="ml-1 size-10 bg-primary text-primary-foreground active:bg-primary/80"
            />
          )}
        </div>
      </div>
      <PhotoInput ref={files} photos={photos} />
      <Sheet title={t("remote.add")} open={sheet === "add"} onClose={() => setSheet(null)}>
        <SheetRow
          icon={<ImagePlus className="size-5 text-muted-foreground" aria-hidden />}
          label={t("remote.addPhoto")}
          disabled={photos.reading || photos.photos.length >= MAX_PHOTOS}
          onClick={() => {
            // Before the sheet goes: a phone opens its picker only while it handles the tap
            files.current?.click();
            setSheet(null);
          }}
        />
        {commands.length > 0 && (
          <SheetRow
            icon={<SquareSlash className="size-5 text-muted-foreground" aria-hidden />}
            label={t("remote.commands")}
            onClick={() => setSheet("commands")}
          />
        )}
      </Sheet>
      <Sheet title={t("remote.commands")} open={sheet === "commands"} onClose={() => setSheet(null)}>
        {commands.map((c) => (
          <SheetRow
            key={c.name}
            label={<span className="font-mono text-command">/{c.name}</span>}
            detail={c.description}
            onClick={() => {
              // A command counts only at the start. What was written becomes its input
              change(`/${c.name} ${text.replace(/^\/\S+\s*/, "")}`);
              setSheet(null);
            }}
          />
        ))}
      </Sheet>
    </form>
  );
}
