import { ArrowUp, AtSign, ImagePlus, ListPlus, Plus, Square, SquareSlash } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";

import { QuoteCard } from "@/components/pane/QuoteCard";
import { ContextRing } from "@/components/pane/composerParts";
import { COMPOSER_PRIMARY_BUTTON } from "@/components/pane/chip";
import { useT, type MessageKey } from "@/i18n";
import { activeMention, insertMention, placeRecipient } from "@/lib/mention";
import { quoteBlock } from "@/lib/quote";
import type { SessionStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useSend } from "./computers";
import type { Info, RemoteSession } from "./feed";
import { addressed, Mentioned, MentionList, NOTHING, stillNamed, useProfiles, type Named, type Pick } from "./mentions";
import { CHIP, ModeChip, ModelChip } from "./Options";
import { tell } from "./notes";
import { MAX_PHOTOS, PhotoInput, PhotoRow, usePhotos } from "./photos";
import { unsent } from "./send";
import { isRunning } from "./status";
import { IconButton, Sheet, SheetRow } from "./ui";

// A phone drops a page it has not shown for a while, and the draft with it
export const draftKey = (session: string) => `plyfold.draft.${session}`;
export const quoteKey = (session: string) => `plyfold.quote.${session}`;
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

/** How long after the focus went it counts as gone */
const LEFT_MS = 60;

/** How long the box takes to change its shape */
const SHAPE_MS = 260;
const TEXT_AFTER_MS = 90;
const SHAPE_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";

/**
 * The box between its one line and all of it. Everything has its new place at once, and only the frame behind it grows
 * or shrinks to it, before what is written fades in: moving the text field would leave an iPhone's caret where it was.
 * `frame` is drawn from the bottom of its parent up, and the buttons at the bottom stay where they are
 */
function useShape(resting: boolean, text: React.RefObject<HTMLElement | null>) {
  const frame = useRef<HTMLDivElement>(null);
  const before = useRef({ resting, height: 0 });
  const moving = useRef<Animation>(undefined);
  // Track the parent's height passively via ResizeObserver instead of forcing layout on every render
  useEffect(() => {
    const parent = frame.current?.parentElement;
    if (!parent) return;
    before.current.height = parent.offsetHeight;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const box = entry.borderBoxSize?.[0]?.blockSize;
      before.current.height = box ?? entry.contentRect.height;
    });
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = frame.current;
    if (!el?.parentElement) return;
    const was = before.current;
    if (was.resting === resting) return;
    const height = el.parentElement.offsetHeight;
    before.current = { resting, height };
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // Turned around half way, it goes on from there
    const from = moving.current?.playState === "running" ? el.getBoundingClientRect().height : was.height;
    moving.current?.cancel();
    moving.current = el.animate([{ height: `${from}px` }, { height: `${height}px` }], { duration: SHAPE_MS, easing: SHAPE_EASING });
    // Once there is a frame around it, and what was in its place is gone
    text.current?.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: SHAPE_MS - TEXT_AFTER_MS,
      delay: TEXT_AFTER_MS,
      fill: "backwards",
      easing: "ease-out",
    });
  }, [resting, text]);
  return frame;
}

/** For what changes with the shape in its own place */
const SHAPED = "duration-[260ms] ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none";

/** Pressing a button leaves the focus, and with it the keyboard, at the text */
const keepFocus = (e: React.MouseEvent) => e.preventDefault();

/** A keyboard on a tablet, or one connected to the phone: Return alone starts a new line, as on the screen's keyboard */
export const sendsIt = (e: React.KeyboardEvent) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing;

/** The text of a message box, as tall as what is written, or only its first line (`line`). The phone draws the letters itself: on an iPhone nothing laid
 * over a field lines up with them, so what the text names is shown above it (Mentioned) instead of colored in it */
export function MessageText({
  ref,
  value,
  line = false,
  className,
  ...rest
}: { ref: React.RefObject<HTMLTextAreaElement | null>; value: string; line?: boolean } & Omit<React.ComponentProps<"textarea">, "ref" | "value">) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = line ? "" : "auto";
    if (line) el.scrollTo(0, 0);
    else el.style.height = `${el.scrollHeight}px`;
  }, [ref, value, line]);
  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      className={cn(
        "min-w-0 resize-none bg-transparent leading-6 outline-none placeholder:text-muted-foreground",
        // What does not fit fades out at the end, since a text field cannot end in "…"
        line
          ? "h-10 overflow-hidden mask-r-from-[calc(100%-1.5rem)] px-2.5 py-2 whitespace-pre"
          : "max-h-40 w-full shrink-0 overflow-y-auto overscroll-contain px-1.5 py-1",
        className,
      )}
      {...rest}
    />
  );
}

export const Composer = memo(function Composer({
  session,
  sessions,
  asking,
  info,
  quote,
  replies,
  onQuote,
  onSent,
  onDetails,
}: {
  session: RemoteSession;
  sessions: RemoteSession[];
  asking: boolean;
  info: Info | null;
  /** What the message replies to */
  quote: string | null;
  /** How many times a reply was begun: each puts the caret in the box */
  replies: number;
  onQuote: (quote: string | null) => void;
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
  /** The person is at the box, or in a sheet opened from it */
  const [writing, setWriting] = useState(false);
  const left = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(left.current), []);
  // Stays the same while the same text is tried again, so the computer can tell it is one message
  const id = useRef<string | null>(null);
  const photos = usePhotos(() => (id.current = null), unsent.get(session.id)?.photos);
  const form = useRef<HTMLFormElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const files = useRef<HTMLInputElement>(null);
  /** One line that leaves the screen to the conversation, until it is pressed */
  const resting = !writing && !photos.reading && photos.photos.length === 0 && !quote;
  const frame = useShape(resting, box);
  const profiles = useProfiles();
  const send = useSend();
  const commands = info?.commands ?? [];
  const named = stillNamed(text, picked);

  // Another quote makes another message
  useEffect(() => {
    id.current = null;
  }, [quote]);
  // Within the tap that began the reply, or an iPhone keeps its keyboard down
  useLayoutEffect(() => {
    if (replies > 0) box.current?.focus();
  }, [replies]);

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
    // A command has to start the message, so the quote waits for the next one
    const name = /^\/(\S+)/.exec(message.text)?.[1];
    const lead = quote && !commands.some((c) => c.name === name) ? quoteBlock(quote) : "";
    id.current ??= crypto.randomUUID();
    const failure = await send.prompt(session.id, { id: id.current, ...message, text: lead + message.text, images: photos.images });
    setBusy(false);
    tell(failure);
    if (failure) return;
    change("", NOTHING);
    if (lead) onQuote(null);
    setCaret(null);
    photos.clear();
    unsent.delete(session.id);
    // The answer needs the room more than the next message. With a keyboard of its own, there is enough
    if (matchMedia("(pointer: coarse)").matches) box.current?.blur();
    onSent();
  };
  const stop = async () => {
    setStopping(true);
    tell(await send.stop(session.id));
    setStopping(false);
  };
  const used = info?.used && info.size ? Math.round((info.used / info.size) * 100) : null;
  // A circle of 20px, not `rounded-full`, whose radius has no length to change from
  const round = cn("size-10", SHAPED, resting ? "row-start-1 rounded-[20px]" : "row-start-2 rounded-lg");
  const button = cn(COMPOSER_PRIMARY_BUTTON, "col-start-3 transition-[border-radius,opacity]", round);
  return (
    <form
      ref={form}
      onBlur={() => {
        clearTimeout(left.current);
        // Once what is pressed instead has the focus, and has been pressed where it was
        left.current = setTimeout(() => {
          const at = document.activeElement;
          if (form.current?.contains(at) || at?.closest("[role=dialog]")) return;
          setWriting(false);
          setCaret(null);
        }, LEFT_MS);
      }}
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
      <div className="group @container relative isolate mx-3 shrink-0 p-[5px]">
        <div
          ref={frame}
          aria-hidden
          className={cn(
            "absolute inset-x-0 bottom-0 -z-10 h-full border border-input bg-card transition-[border-radius,border-color] group-focus-within:border-ring",
            SHAPED,
            resting ? "rounded-[25px]" : "rounded-[calc(var(--radius-lg)+5px)]",
          )}
        />
        {quote && <QuoteCard quote={quote} onRemove={() => onQuote(null)} className="m-1" />}
        <div className="px-1.5 pt-1.5 pb-1 empty:hidden">
          <PhotoRow photos={photos} disabled={busy} />
        </div>
        {!resting && <Mentioned named={named} profiles={profiles} sessions={sessions} />}
        {/* One row while it rests, with the text between the buttons. Else the text has the row above them */}
        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-0.5">
          <MessageText
            ref={box}
            value={text}
            line={resting}
            className={cn("row-start-1", resting ? "col-start-2" : "col-span-3 px-2 pt-1.5")}
            onFocus={() => setWriting(true)}
            readOnly={busy}
            aria-label={t("remote.message")}
            placeholder={t(placeholder(session.status, asking))}
            onChange={(e) => {
              change(e.target.value);
              setCaret(e.target.selectionStart);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={(e) => {
              if (!sendsIt(e)) return;
              e.preventDefault();
              void submit();
            }}
          />
          <IconButton
            Icon={Plus}
            label={t("remote.add")}
            disabled={busy}
            onMouseDown={keepFocus}
            onClick={() => setSheet("add")}
            className={cn("col-start-1 transition-[border-radius,background-color,color]", round, resting && "bg-accent text-foreground")}
            iconClassName="size-5"
          />
          {/* Hidden rather than gone: a sheet of theirs may still be open */}
          <div
            onMouseDown={keepFocus}
            className={cn(
              "col-start-2 flex min-w-0 items-center gap-0.5 transition-[opacity,visibility]",
              SHAPED,
              resting ? "invisible row-start-1 opacity-0 duration-75" : "row-start-2",
            )}
          >
            {info && <ModeChip info={info} />}
            <span className="grow" />
            {used !== null && (
              <button type="button" aria-label={`${t("remote.context")}: ${used}%`} onClick={onDetails} className={cn(CHIP, "shrink-0 text-muted-foreground")}>
                <ContextRing pct={used} />
                <span className="font-mono tabular">{used}%</span>
              </button>
            )}
            {info && <ModelChip agent={session.agent} info={info} />}
          </div>
          {running && !written ? (
            <button type="button" aria-label={t("remote.stop")} disabled={stopping} onMouseDown={keepFocus} onClick={() => void stop()} className={button}>
              <Square className="size-3.5 fill-current" aria-hidden />
            </button>
          ) : (
            <button
              type="submit"
              aria-label={t(running ? "composer.addToQueue" : "composer.send")}
              disabled={!ready}
              onMouseDown={keepFocus}
              className={button}
            >
              {running ? <ListPlus className="size-5" aria-hidden /> : <ArrowUp className="size-5" aria-hidden />}
            </button>
          )}
        </div>
      </div>
      <PhotoInput ref={files} photos={photos} />
      <Sheet title={t("remote.add")} open={sheet === "add"} onClose={() => setSheet(null)}>
        <SheetRow
          icon={<ImagePlus className="size-[18px] text-muted-foreground" aria-hidden />}
          label={t("remote.addPhoto")}
          disabled={photos.reading || photos.photos.length >= MAX_PHOTOS}
          onClick={() => {
            // Before the sheet goes: a phone opens its picker only while it handles the tap
            files.current?.click();
            setSheet(null);
          }}
        />
        <SheetRow
          icon={<AtSign className="size-[18px] text-muted-foreground" aria-hidden />}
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
            icon={<SquareSlash className="size-[18px] text-muted-foreground" aria-hidden />}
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
});

const CommandName = ({ name }: { name: string }) => <span className="font-mono text-xs text-command">/{name}</span>;
