// What waits above the composer: queued messages, and messages from other sessions

import type { PendingMail, ProfileSummary, SessionRecord } from "@/lib/types";
import { memo, useRef, useState } from "react";
import { type Queued, useStore } from "@/state/store";
import { useT } from "@/i18n";
import { ArrowUp, ChevronRight, ListOrdered, Mail, Paperclip, Pencil, Reply, X } from "lucide-react";
import { mailboxPrompt, profilePrompt, recipientMentions, sessionAddress, type SessionRecipient, writtenMessage } from "@/lib/sessionAddress";
import { splitQuote } from "@/lib/quote";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { type Attached, fromPath } from "@/lib/attachments";
import { hasMention, writtenMentions } from "@/lib/mention";
import { isImeKey } from "@/lib/keys";
import { COMPOSER_TEXT_METRICS, COMPOSER_TEXT_WRAP, MENTION } from "./chip";
import { ProfileText } from "./ProfileMention";
import { useAutoGrow } from "./autoGrow";
import { MentionMenu, useMention } from "./Mention";
import { CommandLayer } from "./CommandLayer";

/** What @ offers while a queued message is edited */
interface MentionSources {
  root: string | null;
  agent?: string;
  sessions?: readonly SessionRecord[];
  profiles?: readonly ProfileSummary[];
  ownProfile?: string;
}

export const QueueList = memo(function QueueList({
  scope,
  items,
  busy,
  steer,
  onRemove,
  onSendNow,
  ...mentions
}: MentionSources & {
  scope: string;
  items: Queued[];
  busy: boolean;
  steer: boolean;
  onRemove: (key: string) => void;
  onSendNow: (key: string) => void;
}) {
  const t = useT();
  const held = items[0]?.editing;
  const label = items[0]?.deliveryUncertain
    ? t("composer.queueUnconfirmed")
    : held
      ? t("composer.queueHeldWhileEditing")
      : busy
        ? steer
          ? t("composer.queuedFollowups")
          : t("composer.queueSendAfterTurn")
        : t("composer.queueUnsent");
  if (items.length === 0) return null;
  return (
    <div data-composer-queue className="mb-2 overflow-hidden rounded-lg border bg-card">
      <div className="flex h-7 items-center gap-1.5 px-2.5 text-xs text-muted-foreground">
        <ListOrdered className="size-3.5" aria-hidden />
        {label}
        <span className="font-mono tabular">{items.length}</span>
      </div>
      {items.map((q) => (
        <QueueRow key={q.key} scope={scope} item={q} busy={busy} onRemove={onRemove} onSendNow={onSendNow} {...mentions} />
      ))}
    </div>
  );
});

/** One queued prompt: a single line that opens to the whole text; editing replaces the line with the text box */
function QueueRow({
  scope,
  item: q,
  busy,
  onRemove,
  onSendNow,
  ...mentions
}: MentionSources & {
  scope: string;
  item: Queued;
  busy: boolean;
  onRemove: (key: string) => void;
  onSendNow: (key: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { editQueued, saveQueued } = useStore.getState();
  const handoff = q.ownTurn ? mailboxPrompt(q.text) : null;
  const task = q.ownTurn ? profilePrompt(q.text) : null;
  const body = handoff?.text ?? task?.text ?? q.text;
  // A reply is told by what it says, not by what it quotes
  const replied = splitQuote(body);
  const line = (replied?.rest.trim() || body).split("\n", 1)[0] || q.attachments.map((a) => a.preview.name).join(" ");
  const sendLabel = busy ? t("composer.sendNowInterrupt") : t("composer.sendNow");
  if (q.editing) {
    return (
      <div className="flex items-start gap-1.5 border-t px-2.5 py-1 outline outline-ring">
        <Pencil className="mt-2 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <QueueEdit item={q} onSave={(text, now) => saveQueued(scope, q.key, text, now)} onCancel={() => editQueued(scope, q.key, false)} {...mentions} />
      </div>
    );
  }
  return (
    <div className="border-t">
      <div className="flex h-8 items-center gap-1 pr-1 pl-1.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex h-7 min-w-0 grow items-center gap-1.5 rounded-md px-1 text-left hover:bg-accent"
        >
          <ChevronRight
            className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none", open && "rotate-90")}
            aria-hidden
          />
          {handoff && <span className={cn(MENTION.agent, "px-1.5 max-w-[40%] shrink-0 truncate")}>@{sessionAddress(handoff.peer)}</span>}
          {replied && <Reply className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
          <span className="min-w-0 truncate">{task ? <ProfileText text={line} profiles={task.profiles} /> : line}</span>
          {q.attachments.length > 0 && (
            <span
              className="ml-auto flex shrink-0 items-center gap-1 pl-1 text-xs text-muted-foreground"
              aria-label={t("composer.attachmentsCount", { count: q.attachments.length })}
            >
              <Paperclip className="size-3" aria-hidden />
              <span className="font-mono tabular">{q.attachments.length}</span>
            </span>
          )}
        </button>
        <RowAction label={sendLabel} hint={busy ? t("composer.sendNowInterruptHint") : undefined} disabled={q.now} onClick={() => onSendNow(q.key)} strong>
          <ArrowUp className="size-3.5" aria-hidden />
        </RowAction>
        <RowAction label={t("composer.editQueued")} onClick={() => editQueued(scope, q.key, true)}>
          <Pencil className="size-3.5" aria-hidden />
        </RowAction>
        <RowAction label={t("composer.removeFromQueue")} onClick={() => onRemove(q.key)}>
          <X className="size-3.5" aria-hidden />
        </RowAction>
      </div>
      {open && (
        <div
          className="max-h-48 cursor-text overflow-y-auto px-3 pb-2 pl-8 leading-relaxed wrap-anywhere whitespace-pre-wrap select-text"
          onDoubleClick={() => editQueued(scope, q.key, true)}
        >
          {task ? <ProfileText text={body} profiles={task.profiles} /> : body}
        </div>
      )}
    </div>
  );
}

/** An icon-only button in a queue or mail row, named by its tooltip and aria-label */
function RowAction({
  label,
  hint,
  disabled,
  strong,
  onClick,
  children,
}: {
  label: string;
  hint?: string;
  disabled?: boolean;
  strong?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent disabled:opacity-50",
            strong ? "text-foreground" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{hint ?? label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Messages from other sessions that are waiting for this one to finish what it is doing. They go in by themselves once it
 * has; "send now" stops the running turn so one goes in at once, and removing one means it is not delivered.
 */
export const MailList = memo(function MailList({ scope, busy }: { scope: string; busy: boolean }) {
  const t = useT();
  const items = useStore((s) => s.mail[scope]);
  if (!items?.length) return null;
  return (
    <div data-composer-mail className="mb-2 overflow-hidden rounded-lg border bg-card">
      <div className="flex h-7 items-center gap-1.5 px-2.5 text-xs text-muted-foreground">
        <Mail className="size-3.5" aria-hidden />
        {t("composer.mailWaiting")}
        <span className="font-mono tabular">{items.length}</span>
      </div>
      {items.map((m) => (
        <MailRow key={m.id} scope={scope} mail={m} busy={busy} />
      ))}
    </div>
  );
});

/** One waiting message: a single line with its sender, opened to read the whole text */
function MailRow({ scope, mail, busy }: { scope: string; mail: PendingMail; busy: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { sendMailNow, dropMail } = useStore.getState();
  const Kind = mail.reply ? Reply : Mail;
  const sendLabel = busy ? t("composer.sendNowInterrupt") : t("composer.sendNow");
  return (
    <div className="border-t">
      <div className="flex h-8 items-center gap-1 pr-1 pl-1.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex h-7 min-w-0 grow items-center gap-1.5 rounded-md px-1 text-left hover:bg-accent"
        >
          <ChevronRight
            className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none", open && "rotate-90")}
            aria-hidden
          />
          <Kind className="size-3.5 shrink-0 text-muted-foreground" aria-label={t(mail.reply ? "composer.mailReply" : "composer.mailRequest")} />
          <span className={cn(MENTION.agent, "px-1.5 max-w-[40%] shrink-0 truncate")}>@{sessionAddress(mail.from)}</span>
          <span className="min-w-0 truncate text-muted-foreground">{mail.text.split("\n", 1)[0]}</span>
        </button>
        <RowAction
          label={sendLabel}
          hint={busy ? t("composer.sendNowInterruptHint") : undefined}
          onClick={() => void sendMailNow(scope, mail.id).catch(() => {})}
          strong
        >
          <ArrowUp className="size-3.5" aria-hidden />
        </RowAction>
        <RowAction label={t("composer.mailDrop")} onClick={() => void dropMail(scope, mail.id).catch(() => {})}>
          <X className="size-3.5" aria-hidden />
        </RowAction>
      </div>
      {open && <div className="max-h-48 overflow-y-auto px-3 pb-2 pl-8 leading-relaxed wrap-anywhere whitespace-pre-wrap select-text">{mail.text}</div>}
    </div>
  );
}

/**
 * Editing a queued message in place: ⏎ saves (⇧⏎ for a new line), esc cancels, leaving the field saves. @ works as in
 * the input below: files are attached, and sessions and profiles become who the message goes to
 */
function QueueEdit({
  item,
  root,
  agent,
  sessions,
  profiles,
  ownProfile,
  onSave,
  onCancel,
}: MentionSources & {
  item: Queued;
  onSave: (text: string, now: { attachments: Attached[]; recipients: SessionRecipient[] }) => Promise<string | null>;
  onCancel: () => void;
}) {
  const t = useT();
  const [initial] = useState(() => (item.ownTurn ? writtenMessage(item.text) : { text: item.text, recipients: [] }));
  const [text, setText] = useState(initial.text);
  const [picked, setPicked] = useState<SessionRecipient[]>(initial.recipients);
  const [attached, setAttached] = useState(item.attachments);
  const [error, setError] = useState<string | null>(null);
  const done = useRef(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const ref = useAutoGrow(text);
  // Only what the text still names counts
  const tokens = picked.length ? (recipientMentions(text, picked)?.tokens ?? null) : null;
  const recipients = picked.filter((r) => tokens?.some((token) => token.address === r.address));
  const attachments = attached.filter((a) => !a.mention || hasMention(text, a.mention));
  const files = writtenMentions(text, attachments);
  const layered = !!tokens || files.length > 0;
  const mention = useMention({
    root,
    agent,
    text,
    setText,
    textRef: ref,
    sessions,
    profiles,
    own: ownProfile,
    recipients,
    onPick: (h) =>
      setAttached((cur) => (cur.some((a) => a.wire.kind === "file" && a.wire.path === h.abs) ? cur : [...cur, { ...fromPath(h.abs), mention: h.path }])),
    onPickRecipient: (r) => setPicked((cur) => [...cur.filter((x) => x.id !== r.id), r]),
    picked: attachments.flatMap((a) => (a.mention ? [a.mention] : [])),
  });
  const save = async () => {
    if (done.current) return;
    done.current = true;
    const next = text.trim();
    if (!next || (next === initial.text.trim() && attachments.length === item.attachments.length)) return onCancel();
    const failed = await onSave(next, { attachments, recipients });
    if (!failed) return;
    done.current = false;
    setError(failed);
  };
  return (
    <div ref={boxRef} className="min-w-0 grow">
      <MentionMenu m={mention} boxRef={boxRef} />
      <div className="relative flex min-w-0">
        {layered && <CommandLayer text={text} textRef={ref} recipients={tokens} files={files} />}
        <textarea
          ref={ref}
          aria-label={t("composer.editQueued")}
          value={text}
          autoFocus
          rows={1}
          wrap="soft"
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
            mention.syncCaret();
          }}
          onSelect={mention.syncCaret}
          onFocus={(e) => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length)}
          onKeyDown={(e) => {
            if (mention.onKeyDown(e)) return;
            if (e.key === "Enter" && !e.shiftKey && !isImeKey(e)) {
              e.preventDefault();
              void save();
            } else if (e.key === "Escape") {
              e.preventDefault();
              done.current = true;
              onCancel();
            }
          }}
          onScroll={(e) => {
            const layer = e.currentTarget.previousElementSibling;
            if (layer) layer.scrollTop = e.currentTarget.scrollTop;
          }}
          onBlur={() => void save()}
          className={cn(
            "relative w-full min-w-0 grow resize-none overflow-x-hidden bg-transparent outline-none",
            COMPOSER_TEXT_METRICS,
            COMPOSER_TEXT_WRAP,
            layered && "text-transparent caret-foreground",
          )}
        />
      </div>
      {error && (
        <p role="alert" className="m-0 pb-1 text-xs text-error">
          {error}
        </p>
      )}
    </div>
  );
}
