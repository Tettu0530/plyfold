import { ArrowUp, AtSign, ImagePlus, ListPlus, Plus, Square, SquareSlash } from "lucide-react";
import { useRef, useState } from "react";

import { COMPOSER_FRAME, ContextRing } from "@/components/pane/composerParts";
import { COMPOSER_PRIMARY_BUTTON, COMPOSER_TEXT_WRAP } from "@/components/pane/chip";
import { useT, type MessageKey } from "@/i18n";
import { activeMention, insertMention, placeRecipient } from "@/lib/mention";
import type { SessionStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { Info, RemoteSession } from "./feed";
import { addressed, MarkedText, MentionList, NOTHING, stillNamed, useProfiles, type Named, type Pick } from "./mentions";
import { CHIP, ModeChip, ModelChip } from "./Options";
import { MAX_PHOTOS, PhotoInput, PhotoRow, usePhotos } from "./photos";
import { send, unsent, type Failure } from "./send";
import { isRunning } from "./status";
import { IconButton, Sheet, SheetRow } from "./ui";

// A phone drops a page it has not shown for a while, and the draft with it
export const draftKey = (session: string) => `plyfold.draft.${session}`;
const namedKey = (session: string) => `plyfold.named.${session}`;

function savedNamed(session: string): Named {
  try {
    return { ...NOTHING, ...(JSON.parse(localStorage.getItem(namedKey(session)) ?? "{}") as Partial<Named>) };
  } catch {
    return NOTHING;
  }
}

const placeholder = (status: SessionStatus, asking: boolean): MessageKey =>
  asking
    ? "pane.placeholderQuestion"
    : status === "awaiting_permission"
      ? "pane.placeholderPermission"
      : status === "error"
        ? "pane.placeholderRestart"
        : isRunning(status)
          ? "pane.placeholderWorking"
          : "pane.placeholder";

/** The text of a message box: what is written is drawn on a layer over it, which can color a command and mentions */
export function MessageText({
  ref,
  value,
  layer,
  minRows = 1,
  ...rest
}: { ref: React.Ref<HTMLTextAreaElement>; value: string; layer: React.ReactNode; minRows?: number } & Omit<React.ComponentProps<"textarea">, "ref" | "value">) {
  return (
    <div className="max-h-40 min-h-0 overflow-y-auto overscroll-contain">
      {/* The layer is as tall as the text, and the field takes that height */}
      <div className="grid text-base leading-6" style={{ minHeight: `${minRows * 1.5 + 0.5}rem` }}>
        <div aria-hidden className={cn("remote-layer pointer-events-none col-start-1 row-start-1 min-w-0 px-1.5 py-1", COMPOSER_TEXT_WRAP)}>
          {layer}
          {"\u200b"}
        </div>
        <textarea
          ref={ref}
          rows={1}
          value={value}
          className={cn(
            "col-start-1 row-start-1 h-full w-full min-w-0 resize-none overflow-hidden bg-transparent px-1.5 py-1 text-transparent caret-foreground outline-none placeholder:text-muted-foreground",
            COMPOSER_TEXT_WRAP,
          )}
          {...rest}
        />
      </div>
    </div>
  );
}

export function Composer({
  session,
  sessions,
  asking,
  info,
  onFailure,
  onSent,
  onDetails,
}: {
  session: RemoteSession;
  sessions: RemoteSession[];
  asking: boolean;
  info: Info | null;
  onFailure: (failure: Failure | null) => void;
  onSent: () => void;
  onDetails: () => void;
}) {
  const t = useT();
  const [text, setText] = useState(() => localStorage.getItem(draftKey(session.id)) ?? "");
  const [picked, setPicked] = useState(() => savedNamed(session.id));
  /** Where the caret is, while the box is in use */
  const [caret, setCaret] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sheet, setSheet] = useState<"add" | "commands" | null>(null);
  // Stays the same while the same text is tried again, so the computer can tell it is one message
  const id = useRef<string | null>(null);
  const photos = usePhotos(() => (id.current = null), unsent.get(session.id)?.photos);
  const box = useRef<HTMLTextAreaElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const profiles = useProfiles();
  const commands = info?.commands ?? [];
  const named = stillNamed(text, picked);

  const change = (next: string, nextPicked = picked) => {
    id.current = null;
    setText(next);
    setPicked(nextPicked);
    if (next) {
      localStorage.setItem(draftKey(session.id), next);
      localStorage.setItem(namedKey(session.id), JSON.stringify(stillNamed(next, nextPicked)));
    } else {
      localStorage.removeItem(draftKey(session.id));
      localStorage.removeItem(namedKey(session.id));
    }
  };
  const moveTo = (at: number) => {
    setCaret(at);
    // Once the new text is in the field
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(at, at);
    });
  };

  const typing =
    caret === null
      ? null
      : activeMention(
          text,
          caret,
          named.files,
          named.recipients.map((r) => r.address),
        );
  const command = caret !== null && !typing ? /^\/(\S*)$/.exec(text)?.[1].toLowerCase() : undefined;
  const fitting = command === undefined ? [] : commands.filter((c) => c.name.toLowerCase().includes(command) && c.name !== command);

  const pick = (what: Pick) => {
    if (!typing || caret === null) return;
    const next = what.kind === "file" ? insertMention(text, typing.start, caret, what.path) : placeRecipient(text, typing, caret, what.recipient.address);
    change(
      next.text,
      what.kind === "file"
        ? { ...named, files: [...named.files.filter((f) => f !== what.path), what.path] }
        : { ...named, recipients: [...named.recipients.filter((r) => r.id !== what.recipient.id), what.recipient] },
    );
    moveTo(next.caret);
  };
  const putCommand = (name: string) => {
    // A command counts only at the start. What was written becomes its input
    const next = `/${name} ${text.replace(/^\/\S*\s*/, "")}`;
    change(next);
    moveTo(next.length);
  };

  const message = addressed(text, picked);
  const written = !!text.trim() || photos.photos.length > 0;
  const ready = (!!message.text.trim() || photos.photos.length > 0) && !busy && !photos.reading;
  const running = isRunning(session.status);
  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    id.current ??= crypto.randomUUID();
    const failure = await send.prompt(session.id, { id: id.current, ...message, images: photos.images });
    setBusy(false);
    onFailure(failure);
    if (failure) return;
    change("", NOTHING);
    setCaret(null);
    photos.clear();
    unsent.delete(session.id);
    onSent();
  };
  const stop = async () => {
    setStopping(true);
    onFailure(await send.stop(session.id));
    setStopping(false);
  };
  const used = info?.used && info.size ? Math.round((info.used / info.size) * 100) : null;
  const button = cn(COMPOSER_PRIMARY_BUTTON, "size-9");
  return (
    <form
      className="flex max-h-[70%] shrink-0 flex-col pb-[calc(var(--home)+0.5rem)]"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {typing && <MentionList query={typing.query} session={session} sessions={sessions} profiles={profiles} named={named} onPick={pick} />}
      {fitting.length > 0 && (
        <div className="mx-3 mb-1 max-h-64 shrink overflow-y-auto overscroll-contain rounded-lg border bg-popover p-1 text-popover-foreground shadow-md">
          {fitting.map((c) => (
            <SheetRow key={c.name} label={<CommandName name={c.name} />} detail={c.description} onClick={() => putCommand(c.name)} />
          ))}
        </div>
      )}
      <div className={cn(COMPOSER_FRAME, "mx-3 shrink-0 p-1.5")}>
        <div className="px-1.5 pt-1.5 pb-1 empty:hidden">
          <PhotoRow photos={photos} disabled={busy} />
        </div>
        <MessageText
          ref={box}
          value={text}
          layer={<MarkedText text={text} recipients={named.recipients} files={named.files} commands={commands} profiles={profiles} typed />}
          readOnly={busy}
          aria-label={t("remote.message")}
          placeholder={t(placeholder(session.status, asking))}
          onChange={(e) => {
            change(e.target.value);
            setCaret(e.target.selectionStart);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
        />
        <div className="flex min-w-0 items-center gap-0.5">
          <IconButton Icon={Plus} label={t("remote.add")} disabled={busy} onClick={() => setSheet("add")} className="size-9 rounded-md" />
          {info && <ModeChip info={info} onFailure={onFailure} />}
          <span className="grow" />
          {used !== null && (
            <button type="button" aria-label={`${t("remote.context")}: ${used}%`} onClick={onDetails} className={cn(CHIP, "shrink-0 text-muted-foreground")}>
              <ContextRing pct={used} />
              <span className="font-mono tabular">{used}%</span>
            </button>
          )}
          {info && <ModelChip agent={session.agent} info={info} onFailure={onFailure} />}
          {running && !written ? (
            <button type="button" aria-label={t("remote.stop")} disabled={stopping} onClick={() => void stop()} className={button}>
              <Square className="size-3 fill-current" aria-hidden />
            </button>
          ) : (
            <button type="submit" aria-label={t(running ? "composer.addToQueue" : "composer.send")} disabled={!ready} className={button}>
              {running ? <ListPlus className="size-4" aria-hidden /> : <ArrowUp className="size-4" aria-hidden />}
            </button>
          )}
        </div>
      </div>
      <PhotoInput ref={files} photos={photos} />
      <Sheet title={t("remote.add")} open={sheet === "add"} onClose={() => setSheet(null)}>
        <SheetRow
          icon={<ImagePlus className="size-4 text-muted-foreground" aria-hidden />}
          label={t("remote.addPhoto")}
          disabled={photos.reading || photos.photos.length >= MAX_PHOTOS}
          onClick={() => {
            // Before the sheet goes: a phone opens its picker only while it handles the tap
            files.current?.click();
            setSheet(null);
          }}
        />
        <SheetRow
          icon={<AtSign className="size-4 text-muted-foreground" aria-hidden />}
          label={t("remote.mention")}
          onClick={() => {
            const next = `${text}${!text || /\s$/.test(text) ? "" : " "}@`;
            change(next);
            setSheet(null);
            // The sheet gives the focus back as it goes
            setTimeout(() => moveTo(next.length), 200);
          }}
        />
        {commands.length > 0 && (
          <SheetRow
            icon={<SquareSlash className="size-4 text-muted-foreground" aria-hidden />}
            label={t("remote.commands")}
            onClick={() => setSheet("commands")}
          />
        )}
      </Sheet>
      <Sheet title={t("remote.commands")} open={sheet === "commands"} onClose={() => setSheet(null)}>
        {commands.map((c) => (
          <SheetRow
            key={c.name}
            label={<CommandName name={c.name} />}
            detail={c.description}
            onClick={() => {
              setSheet(null);
              putCommand(c.name);
            }}
          />
        ))}
      </Sheet>
    </form>
  );
}

const CommandName = ({ name }: { name: string }) => <span className="font-mono text-xs text-command">/{name}</span>;
