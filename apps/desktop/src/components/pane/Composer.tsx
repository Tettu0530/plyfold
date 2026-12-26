import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  ArrowUp,
  ChevronRight,
  Hand,
  ListOrdered,
  ListTree,
  ListPlus,
  Mail,
  Minimize2,
  NotebookPen,
  Paperclip,
  Pencil,
  Repeat,
  Reply,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { money, tokens } from "@/lib/format";
import type {
  ApprovalMode,
  Category,
  ConfigOption,
  ContextBreakdown,
  PendingMail,
  ProfileSummary,
  SessionDetails,
  SessionRecord,
  SlashCommand,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { isDangerMode, ModeIcon, modeLabel, Spinner } from "../icons";
import { Keys } from "../Keys";
import { ContextRing } from "./composerParts";
import { CHIP_TRIGGER, COMPOSER_PRIMARY_BUTTON, COMPOSER_TEXT_METRICS, COMPOSER_TEXT_WRAP, SESSION_MENTION } from "./chip";
import { fromPath, type Attached } from "@/lib/attachments";
import { readComposerDraft, saveComposerDraft } from "@/state/composerDrafts";

import { AttachBox, useAttachments } from "./Attachments";
import { MentionMenu, useMention } from "./Mention";
import { commandAt, ghostHint, SlashMenu, useSlash } from "./Slash";
import { useAutoGrow } from "./autoGrow";
import { isImeKey, isSendKey } from "@/lib/keys";
import { useStore, type Queued } from "@/state/store";
import { api, inTauri } from "@/lib/api";
import { mergeCommands, pluginCommandAt, usePluginCommands } from "@/state/plugins";
import {
  mailboxPrompt,
  profilePrompt,
  recipientMentions,
  recipientProfile,
  sessionAddress,
  writtenMessage,
  type MentionToken,
  type SessionRecipient,
} from "@/lib/sessionAddress";
import { ProfileMention, ProfileText } from "./ProfileMention";
import { useT, type MessageKey } from "@/i18n";
import { ModelMenu } from "./ModelMenu";
import { hasMention, removeMention } from "@/lib/mention";

function option(info: SessionDetails | null, c: Category): ConfigOption | undefined {
  return info?.config.find((o) => o.category === c);
}

function currentMode(info: SessionDetails | null): string | null {
  return option(info, "mode")?.current ?? info?.current_mode ?? null;
}

function modeChoices(info: SessionDetails | null): string[] {
  const o = option(info, "mode");
  if (o) return o.choices.map((c) => c.value);
  return info?.modes.map((m) => m.value) ?? [];
}

/** Names of the rows a context plugin marks with a known id */
const CONTEXT_ROW_LABELS: Record<string, MessageKey> = {
  system_prompt: "composer.ctxSystemPrompt",
  system_tools: "composer.ctxSystemTools",
  mcp_tools: "composer.ctxMcpTools",
  mcp_instructions: "composer.ctxMcpInstructions",
  custom_agents: "composer.ctxCustomAgents",
  memory_files: "composer.ctxMemoryFiles",
  skills: "composer.ctxSkills",
  messages: "composer.ctxMessages",
  free_space: "composer.ctxFreeSpace",
  autocompact_buffer: "composer.ctxAutocompactBuffer",
  compact_buffer: "composer.ctxCompactBuffer",
};

/**
 * What fills the context window, read by a plugin when asked (the agent answers in a turn kept out of the transcript).
 * Shown only when a plugin reads this session's agent
 */
function ContextBreakdownView({ session, size, disabled }: { session: string; size: number; disabled?: boolean }) {
  const t = useT();
  const [available, setAvailable] = useState(false);
  const [state, setState] = useState<{ loading?: boolean; data?: ContextBreakdown; error?: string }>({});
  useEffect(() => {
    let alive = true;
    api
      .hasContextBreakdown(session)
      .then((v) => alive && setAvailable(v))
      .catch(() => alive && setAvailable(false));
    return () => {
      alive = false;
    };
  }, [session]);
  if (!available) return null;
  const load = () => {
    setState({ loading: true });
    api
      .contextBreakdown(session)
      .then((data) => setState(data ? { data } : {}))
      .catch((e: unknown) => setState({ error: String(e) }));
  };
  const data = state.data;
  if (!data) {
    return (
      <div className="flex flex-col gap-1.5">
        <button
          type="button"
          disabled={disabled || state.loading}
          onClick={load}
          className="flex items-center justify-center gap-1.5 rounded-md border border-input px-2 py-1.5 hover:bg-accent disabled:opacity-40"
        >
          {state.loading ? <Spinner className="size-3.5" aria-hidden /> : <ListTree className="size-3.5" aria-hidden />}
          {state.loading ? t("composer.contextBreakdownLoading") : t("composer.contextBreakdown")}
        </button>
        {state.error && <p className="text-error">{t("composer.contextBreakdownFailed", { error: state.error })}</p>}
      </div>
    );
  }
  const whole = data.size ?? size;
  const order = { used: 0, buffer: 1, free: 2 } as const;
  const rows = [...data.rows].sort((a, b) => order[a.kind] - order[b.kind] || (a.kind === "used" ? b.tokens - a.tokens : 0));
  return (
    <ul className="flex flex-col gap-1 border-t pt-2">
      {rows.map((r, i) => {
        const label = r.id && CONTEXT_ROW_LABELS[r.id] ? t(CONTEXT_ROW_LABELS[r.id]) : r.name;
        const pct = whole > 0 ? Math.min(100, (r.tokens / whole) * 100) : 0;
        return (
          <li key={`${r.name}-${i}`} className="grid grid-cols-[1fr_3rem_auto] items-center gap-2">
            <span className={cn("truncate", r.kind !== "used" && "text-muted-foreground")} title={label}>
              {label}
            </span>
            <span className="block h-1 overflow-hidden rounded-sm bg-muted">
              <span className={cn("block h-full", r.kind === "used" ? "bg-foreground" : "bg-muted-foreground/50")} style={{ width: `${pct}%` }} />
            </span>
            <span className="text-right font-mono tabular">{tokens(r.tokens)}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** How full the context window is, as a ring that closes */
/** Context usage. Click to show the breakdown */
function ContextMeter({
  info,
  pct,
  session,
  onCompact,
  onHandoff,
  compactDisabled,
}: {
  info: SessionDetails;
  pct: number;
  session?: string;
  onCompact?: () => void;
  onHandoff?: () => void;
  compactDisabled?: boolean;
}) {
  const t = useT();
  const total = info.total;
  const rows: [string, string][] = [
    [t("composer.inputTotal"), tokens(total.input + total.cached_read + total.cached_write)],
    [t("composer.cachedPart"), tokens(total.cached_read + total.cached_write)],
    [t("composer.outputTotal"), tokens(total.output)],
    [t("composer.costTotal"), info.cost ? money(info.cost.amount, info.cost.currency) : "—"],
  ];
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`${t("composer.contextDetails")} ${pct}%`}
          title={t("composer.contextUsage")}
          className="hidden h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 font-mono @[9rem]:flex text-xs text-muted-foreground tabular hover:bg-accent hover:text-foreground data-[state=open]:bg-accent"
        >
          <ContextRing pct={pct} />
          <span className="hidden @[18rem]:inline">{pct}%</span>
        </button>
      </PopoverTrigger>
      <PopoverContent inset="normal" side="top" align="end" className={cn("z-[58] flex w-64 flex-col gap-2 text-xs")}>
        <div className="flex items-baseline justify-between">
          <span className="font-medium">{t("composer.context")}</span>
          <span className="font-mono tabular">
            {tokens(info.context_used ?? 0)} / {tokens(info.context_size ?? 0)}
          </span>
        </div>
        <span className="block h-1.5 overflow-hidden rounded-full bg-muted">
          <span className="block h-full bg-foreground" style={{ width: `${pct}%` }} />
        </span>
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 font-mono tabular">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="font-sans text-muted-foreground">{k}</dt>
              <dd className="text-right">{v}</dd>
            </div>
          ))}
        </dl>
        {session && <ContextBreakdownView session={session} size={info.context_size ?? 0} disabled={compactDisabled} />}
        {info.reported_model && (
          <p className="text-muted-foreground">
            {t("composer.reportedModel")} <span className="font-mono text-foreground">{info.reported_model}</span>
          </p>
        )}
        {onCompact && (
          <button
            type="button"
            disabled={compactDisabled}
            onClick={onCompact}
            className="flex items-center justify-center gap-1.5 rounded-md border border-input px-2 py-1.5 hover:bg-accent disabled:opacity-40"
          >
            <Minimize2 className="size-3.5" aria-hidden />
            {t("composer.compactContext")}
          </button>
        )}
        {onHandoff && (
          <button
            type="button"
            disabled={compactDisabled}
            onClick={onHandoff}
            className="flex items-center justify-center gap-1.5 rounded-md border border-input px-2 py-1.5 hover:bg-accent disabled:opacity-40"
          >
            <NotebookPen className="size-3.5" aria-hidden />
            {t("composer.handoffReset")}
          </button>
        )}
      </PopoverContent>
    </Popover>
  );
}

type SetOption = (c: Category, v: string) => void;

/** The model and effort of a session, one chip and one menu */
export function ModelSelect({ agent, info, onSet, align }: { agent: string; info: SessionDetails | null; onSet: SetOption; align?: "start" | "end" }) {
  return <ModelMenu agent={agent} model={option(info, "model")} effort={option(info, "thought_level")} onSet={onSet} align={align} />;
}

/**
 * What the agent may do without asking: its own modes in a coding session, or Ask / Auto (approvalMode) in an everyday
 * conversation or side chat. ⇧⇥ in the input goes through them
 */
export function ModeSelect({
  info,
  onSet,
  approvalMode,
  approvalHint,
  onApprovalMode,
  compact = false,
}: {
  info: SessionDetails | null;
  onSet: SetOption;
  approvalMode?: ApprovalMode;
  approvalHint?: string;
  onApprovalMode?: (mode: ApprovalMode) => void;
  /** Inside the input: only the icon when there is little room */
  compact?: boolean;
}) {
  const t = useT();
  const approvalOnly = !!(approvalMode && onApprovalMode);
  const mode = approvalOnly ? approvalMode : currentMode(info);
  const modes: readonly string[] = approvalOnly ? ["ask", "auto"] : info?.mode_locked ? [] : modeChoices(info);
  if (modes.length === 0) return null;
  const danger = (m: string | null) => !approvalOnly && isDangerMode(m);
  const icon = (m: string | null) =>
    approvalOnly ? (
      m === "auto" ? (
        <Repeat className="size-3.5 shrink-0" aria-hidden />
      ) : (
        <Hand className="size-3.5 shrink-0" aria-hidden />
      )
    ) : (
      <ModeIcon mode={m} />
    );
  const label = (m: string | null) => (approvalOnly ? (m === "auto" ? t("composer.approvalAuto") : t("composer.approvalAsk")) : modeLabel(m));
  const description = approvalOnly
    ? approvalHint
    : option(info, "mode")
        ?.choices.find((choice) => choice.value === mode)
        ?.description?.trim() || info?.modes.find((choice) => choice.value === mode)?.description?.trim();
  return (
    <Select value={mode ?? undefined} onValueChange={(v) => (approvalOnly ? onApprovalMode(v as ApprovalMode) : onSet("mode", v))}>
      <Tooltip>
        <TooltipTrigger asChild>
          <SelectTrigger
            aria-label={t("composer.switchMode", { mode: label(mode) })}
            className={cn(
              CHIP_TRIGGER,
              "min-w-0",
              danger(mode) ? "text-error" : "text-muted-foreground hover:text-foreground",
              compact && "hidden h-7 data-[size=default]:h-7 @[11rem]:flex",
            )}
          >
            {icon(mode)}
            <span className={cn("min-w-0 truncate", compact && "hidden @[21rem]:inline")}>{label(mode)}</span>
          </SelectTrigger>
        </TooltipTrigger>
        {/* The ⇧⇥ hint lives here rather than inside the chip */}
        <TooltipContent side="top" className="flex max-w-[min(20rem,var(--radix-tooltip-content-available-width))] flex-col gap-1.5">
          {compact && <span className="font-medium">{label(mode)}</span>}
          <span>{description || t("composer.modeHint")}</span>
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <Keys keys={["shift", "tab"]} />
            {t("composer.cycleMode")}
          </span>
        </TooltipContent>
      </Tooltip>
      <SelectContent position="popper" side="top" align="start" sideOffset={6} className="z-[58]">
        {modes.map((m) => (
          <SelectItem key={m} value={m} className={cn(danger(m) && "text-error")}>
            <span className="flex items-center gap-1.5">
              {icon(m)}
              {label(m)}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Whether a session's model, effort or mode can be chosen yet */
export const hasChoices = (info: SessionDetails | null) => !!option(info, "model") || !!option(info, "thought_level") || modeChoices(info).length > 0;

function contextShare(info: SessionDetails | null): number | null {
  return info?.context_used != null && info.context_size ? Math.round((info.context_used / info.context_size) * 100) : null;
}

/** What @ offers while a queued message is edited */
interface MentionSources {
  root: string | null;
  sessions?: readonly SessionRecord[];
  profiles?: readonly ProfileSummary[];
}

const QueueList = memo(function QueueList({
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
  const line = body.split("\n", 1)[0] || q.attachments.map((a) => a.preview.name).join(" ");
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
          {handoff && <span className={cn(SESSION_MENTION, "max-w-[40%] shrink-0 truncate")}>@{sessionAddress(handoff.peer)}</span>}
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
const MailList = memo(function MailList({ scope, busy }: { scope: string; busy: boolean }) {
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
          <span className={cn(SESSION_MENTION, "max-w-[40%] shrink-0 truncate")}>@{sessionAddress(mail.from)}</span>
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

const EMPTY_QUEUE: Queued[] = [];
const EMPTY_COMMANDS: SlashCommand[] = [];
/** Plyfold's own command that opens the form for an Ultra Workflow, and a line that runs it */
const ULTRA_COMMAND = "ultra-workflow";
const ULTRA_LINE = /^\/ultra-workflow(?:\s+([\s\S]*))?$/;
const CLEAR_COMMAND = "clear";
const HANDOFF_COMMAND = "handoff";
const EMPTY_MODELS: string[] = [];

/**
 * Editing a queued message in place: ⏎ saves (⇧⏎ for a new line), esc cancels, leaving the field saves. @ works as in
 * the input below: files are attached, and sessions and profiles become who the message goes to
 */
function QueueEdit({
  item,
  root,
  sessions,
  profiles,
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
  const mention = useMention({
    root,
    text,
    setText,
    textRef: ref,
    sessions,
    profiles,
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
        {tokens && <CommandLayer text={text} head={0} ghost={null} textRef={ref} recipients={tokens} />}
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
            tokens && "text-transparent caret-foreground",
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

/**
 * Drawn behind the composer's textarea while its text starts with a whole slash command: the same text, laid out the
 * same way, with the command in blue and the command's input hint after "/name ". The textarea's own text is
 * transparent then, so typing, the caret, selection and IME input are untouched
 */
export function CommandLayer({
  text,
  head,
  ghost,
  textRef,
  recipients,
}: {
  text: string;
  /** How many leading characters are drawn in the command colour */
  head: number;
  ghost: string | null;
  textRef: React.RefObject<HTMLTextAreaElement | null>;
  /** Who the text names with @, each drawn as a mention */
  recipients: MentionToken[] | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Follow the textarea's scroll when it is taller than its box
  useEffect(() => {
    if (ref.current && textRef.current) ref.current.scrollTop = textRef.current.scrollTop;
  }, [text, textRef]);
  return (
    // A little wider than the text, so a logo at the start of a line is not cut off
    <div
      ref={ref}
      aria-hidden
      className={cn("pointer-events-none absolute -inset-x-1 inset-y-0 overflow-hidden", COMPOSER_TEXT_METRICS, COMPOSER_TEXT_WRAP, "px-1")}
    >
      {recipients ? (
        <>
          {recipients.map((r, i) => (
            <span key={r.start}>
              {text.slice(i === 0 ? 0 : recipients[i - 1].end, r.start)}
              {recipientProfile(r) !== null ? (
                <ProfileMention typed name={recipientProfile(r)!} text={text.slice(r.start, r.end)} />
              ) : (
                <span data-session-mention className={SESSION_MENTION}>
                  {text.slice(r.start, r.end)}
                </span>
              )}
            </span>
          ))}
          {text.slice(recipients[recipients.length - 1].end)}
        </>
      ) : (
        <>
          <span className="text-command">{text.slice(0, head)}</span>
          {text.slice(head)}
        </>
      )}
      {ghost && <span className="text-muted-foreground">{ghost}</span>}
    </div>
  );
}

export const Composer = memo(function Composer({
  scope,
  agent,
  info,
  disabled,
  busy = false,
  placeholder,
  onSend,
  sessionRecipients,
  profileRecipients,
  onSendTo,
  onSet,
  onStop,
  queue = EMPTY_QUEUE,
  onUnqueue,
  onSendQueued,
  onShell,
  onCd,
  onUltraWorkflow,
  onReset,
  onHandoff,
  root = null,
  commands,
  noPickers = false,
  noMode = false,
  noAttachments = false,
  approvalMode,
  approvalHint,
  onApprovalMode,
}: {
  scope: string;
  agent: string;
  info: SessionDetails | null;
  disabled: boolean;
  /** Mid-turn (sending queues the message; with empty text the send button becomes stop) */
  busy?: boolean;
  placeholder: string;
  onSend: (text: string, attachments: Attached[]) => void;
  sessionRecipients?: readonly SessionRecord[];
  /** Profiles that can be given work with @ */
  profileRecipients?: readonly ProfileSummary[];
  /** Send a message addressed to sessions or profiles: as written, and what follows the addresses. The error, if any */
  onSendTo?: (recipients: SessionRecipient[], text: string, attachments: Attached[], body: string) => Promise<string | null>;
  onSet: (c: Category, v: string) => void;
  onStop?: () => void;
  queue?: Queued[];
  onUnqueue?: (key: string) => void;
  onSendQueued?: (key: string) => void;
  /** `!command` in the input runs the command instead of sending it to the agent */
  onShell?: (command: string) => void;
  /** `/cd folder` moves the session to another folder (only for a session working in a folder directly); the error, if any */
  onCd?: (path: string) => Promise<string | null>;
  /** /ultra-workflow opens the form that starts an Ultra Workflow from this session, with what was typed after it */
  onUltraWorkflow?: (goal: string) => void;
  /** /clear: the agent starts over with an empty context. Resolves to why it could not, or null */
  onReset?: () => Promise<string | null>;
  /** /handoff: the same after the agent has written a note to carry over */
  onHandoff?: () => Promise<string | null>;
  /** Working directory for @-mentions (the session's worktree or repository) */
  root?: string | null;
  /** Slash commands to complete after "/" */
  commands?: SlashCommand[];
  /** Hide the model, effort and mode pickers, and ⇧⇥ (the side chat) */
  noPickers?: boolean;
  /** Hide only the mode picker and ⇧⇥ */
  noMode?: boolean;
  /** Takes no files: no attach menu, drop, pasted images or @ files (the side chat) */
  noAttachments?: boolean;
  /** Auto vs Ask approval mode toggle */
  approvalMode?: ApprovalMode;
  approvalHint?: string;
  onApprovalMode?: (mode: ApprovalMode) => void;
}) {
  const t = useT();
  // What was typed here and not sent comes back when the input shows again (another tab, a reopened pane, a restart)
  const [saved] = useState(() => readComposerDraft(scope));
  const [text, setText] = useState(saved?.text ?? "");
  // The sessions and profiles a message is addressed to: each one picked with @ and still mentioned somewhere in the text
  const [recipients, setRecipients] = useState<SessionRecipient[]>(saved?.recipients ?? []);
  const [recipientError, setRecipientError] = useState<string | null>(null);
  const [sendingToSession, setSendingToSession] = useState(false);
  const range = recipients.length ? recipientMentions(text, recipients) : null;
  const updateText = (value: string) => {
    setText(value);
    if (recipients.length) {
      const still = recipientMentions(value, recipients)?.tokens ?? [];
      const kept = recipients.filter((r) => still.some((t) => t.address === r.address));
      if (kept.length !== recipients.length) setRecipients(kept);
    }
    setRecipientError(null);
  };
  // Shell mode: typing "!" into an empty input turns it into a command line. The "!" itself is not kept
  const [shell, setShell] = useState(false);
  const shellMode = shell && !!onShell;
  // A chip added with @ and its "@path" in the text are kept together: removing either removes the other
  const att = useAttachments({
    scope,
    initialItems: noAttachments ? undefined : saved?.attachments,
    disabled: noAttachments,
    onMentionRemoved: (path) =>
      setText((cur) => {
        const lead = recipients.length ? (recipientMentions(cur, recipients)?.leadEnd ?? 0) : 0;
        return cur.slice(0, lead) + removeMention(cur.slice(lead), path);
      }),
  });
  useEffect(() => saveComposerDraft(scope, { text, recipients, attachments: att.items }), [scope, text, recipients, att.items]);
  const sendKey = useStore((s) => s.settings.send_key ?? "enter");
  const steer = useStore((s) => s.settings.steer_while_working !== false) && !!info?.supports_steering;
  const textRef = useAutoGrow(text);
  const pickedMentions = useMemo(() => att.items.flatMap((a) => (a.mention ? [a.mention] : [])), [att.items]);
  const mention = useMention({
    root: noAttachments ? null : root,
    text: shellMode || sendingToSession ? "" : text,
    setText: updateText,
    textRef,
    sessions: sessionRecipients,
    profiles: profileRecipients,
    recipients,
    onPick: (h) => att.addMention(h.abs, h.path),
    onPickRecipient: (picked) => setRecipients((cur) => (cur.some((r) => r.id === picked.id) ? cur : [...cur, picked])),
    picked: pickedMentions,
  });
  // "/" at the start lists the agent's slash commands
  // and the session's plugin commands after them
  const pluginCommands = usePluginCommands(scope);
  const cdCommand = useMemo<SlashCommand | null>(
    () => (onCd ? { name: "cd", description: t("composer.cdDescription"), hint: t("composer.cdHint"), local: true } : null),
    [onCd, t],
  );
  const ultraCommand = useMemo<SlashCommand | null>(
    () => (onUltraWorkflow ? { name: ULTRA_COMMAND, description: t("composer.ultraDescription"), hint: t("composer.ultraHint"), local: true } : null),
    [onUltraWorkflow, t],
  );
  const contextCommands = useMemo<SlashCommand[]>(
    () => [
      ...(onReset ? [{ name: CLEAR_COMMAND, description: t("composer.clearDescription"), hint: null, local: true }] : []),
      ...(onHandoff ? [{ name: HANDOFF_COMMAND, description: t("composer.handoffDescription"), hint: null, local: true }] : []),
    ],
    [onReset, onHandoff, t],
  );
  const cmds = useMemo(() => {
    const merged = mergeCommands(commands ?? info?.commands ?? EMPTY_COMMANDS, pluginCommands);
    const own = [cdCommand, ultraCommand, ...contextCommands].filter((c): c is SlashCommand => c !== null);
    return own.length
      ? mergeCommands(
          own,
          merged.filter((c) => !own.some((o) => o.name === c.name)),
        )
      : merged;
  }, [commands, info?.commands, pluginCommands, cdCommand, ultraCommand, contextCommands]);
  // Folders for what is typed after /cd, relative to the session's folder unless it starts with / or ~
  const cdQuery = cdCommand && !shellMode ? (/^\/cd\s+(\S*)$/.exec(text)?.[1] ?? null) : null;
  const [dirs, setDirs] = useState<string[]>([]);
  useEffect(() => {
    if (cdQuery === null || !inTauri) {
      setDirs([]);
      return;
    }
    let live = true;
    const input = cdQuery === "" ? `${root ?? "~"}/` : /^[/~]/.test(cdQuery) ? cdQuery : `${root ?? "~"}/${cdQuery}`;
    const timer = setTimeout(() => {
      void api
        .completeDirs(input)
        .then((found) => live && setDirs(found.map((d) => `${d.path}/`)))
        .catch(() => live && setDirs([]));
    }, 80);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [cdQuery, root]);
  const supportsCompaction = useMemo(() => cmds.some((command) => command.name === "compact"), [cmds]);
  const models = useMemo(() => option(info, "model")?.choices.map((c) => c.value) ?? EMPTY_MODELS, [info]);
  const handleRemoveQueued = useCallback((k: string) => onUnqueue?.(k), [onUnqueue]);
  const handleSendQueued = useCallback((key: string) => onSendQueued?.(key), [onSendQueued]);
  const handleCompact = useCallback(() => onSend("/compact", []), [onSend]);
  const runContext = useCallback(
    (name: string) => {
      const run = name === CLEAR_COMMAND ? onReset : name === HANDOFF_COMMAND ? onHandoff : undefined;
      if (!run) return false;
      setRecipientError(null);
      void run().then(setRecipientError);
      return true;
    },
    [onReset, onHandoff],
  );
  const handleHandoff = useCallback(() => void runContext(HANDOFF_COMMAND), [runContext]);
  const runLocal = useCallback(
    (c: SlashCommand, rest: string) => {
      if (!c.local || c.name !== ULTRA_COMMAND || !onUltraWorkflow) return false;
      onUltraWorkflow(rest);
      return true;
    },
    [onUltraWorkflow],
  );
  const slash = useSlash({ commands: cmds, models, dirs, text: shellMode ? "" : text, setText, textRef, onRun: runLocal });
  // A whole command at the start is shown in blue, and its input hint faintly after "/name " (see CommandLayer)
  const command = shellMode ? null : commandAt(text, cmds);
  // In shell mode the command's name is coloured the same way
  const head = command ? command.name.length + 1 : shellMode ? (/^\s*\S*/.exec(text)?.[0].length ?? 0) : 0;
  const ghost = shellMode ? null : ghostHint(text, slash.caret, cmds);
  useEffect(() => {
    att.syncMentions(range ? text.slice(range.leadEnd) : text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, range?.leadEnd]);
  // Text sent here from elsewhere (an answer from the side chat), or just a request for focus (empty text)
  const insert = useStore((s) => (s.composerInsert?.scope === scope ? s.composerInsert : null));
  useEffect(() => {
    if (!insert) return;
    if (insert.text) setText((cur) => (cur.trim() ? `${cur.trimEnd()}\n\n${insert.text}` : insert.text));
    textRef.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insert?.n]);
  const typed = (range ? text.slice(range.leadEnd) : text).trim();
  const canSend = !disabled && !sendingToSession && (shellMode ? !!typed : !!typed || att.items.length > 0);
  // Mid-turn with empty text, the send button becomes stop
  const stopMode = !shellMode && busy && !text.trim() && att.items.length === 0 && !!onStop;
  const send = async () => {
    if (!canSend) return;
    if (shellMode) {
      onShell?.(text.trim());
      setText("");
      setShell(false);
      return;
    }
    // /cd moves the session; nothing is sent to the agent
    const cd = cdCommand ? /^\/cd(?:\s+([\s\S]*))?$/.exec(typed) : null;
    if (cd && onCd) {
      const target = (cd[1] ?? "").trim().replace(/\/+$/, "") || "~";
      const path = /^[/~]/.test(target) ? target : `${root ?? "~"}/${target}`;
      const error = await onCd(path);
      if (error) {
        setRecipientError(error);
        return;
      }
      updateText("");
      att.clear();
      return;
    }
    // /clear and /handoff are Plyfold's own, for every agent
    const own = /^\/(\S+)$/.exec(typed)?.[1];
    if (own && runContext(own)) {
      updateText("");
      att.clear();
      return;
    }
    // /ultra-workflow opens its form with the goal typed after it; nothing is sent to the agent
    const ultra = ultraCommand ? ULTRA_LINE.exec(typed) : null;
    if (ultra && onUltraWorkflow) {
      onUltraWorkflow((ultra[1] ?? "").trim());
      updateText("");
      att.clear();
      return;
    }
    // A plugin command is sent as the prompt its template expands to
    let body = typed;
    const plugin = pluginCommandAt(typed, cmds);
    if (plugin) {
      try {
        body = await api.expandPluginCommand(scope, plugin.name, plugin.args);
      } catch (e) {
        setRecipientError(String(e));
        return;
      }
    }
    if (recipients.length && range?.all && onSendTo) {
      setSendingToSession(true);
      try {
        const error = await onSendTo(recipients, text, att.items, body);
        if (error) {
          setRecipientError(error);
          return;
        }
      } catch {
        setRecipientError(t("composer.sessionRecipientUnavailable"));
        return;
      } finally {
        setSendingToSession(false);
      }
    } else onSend(body, att.items);
    updateText("");
    att.clear();
  };
  const modes = noPickers || noMode || info?.mode_locked ? [] : modeChoices(info);
  const mode = currentMode(info);
  const ctxPct = contextShare(info);

  return (
    // Same width as the conversation above in a wide pane (its edges line up with the messages, as in a narrow one)
    <div data-session-composer className="flex shrink-0 flex-col gap-1 px-[max(0.75rem,calc((100%_-_53rem)/2))] pb-1.5">
      <MailList scope={scope} busy={busy} />
      <QueueList
        scope={scope}
        items={queue}
        busy={busy}
        steer={steer}
        root={noAttachments ? null : root}
        sessions={sessionRecipients}
        profiles={profileRecipients}
        onRemove={handleRemoveQueued}
        onSendNow={handleSendQueued}
      />
      <MentionMenu m={mention} boxRef={att.boxRef} />
      <SlashMenu m={slash} boxRef={att.boxRef} />
      {recipientError && (
        <p role="alert" className="px-1 text-xs text-error">
          {recipientError}
        </p>
      )}
      <AttachBox
        att={att}
        lead={
          shellMode ? (
            <button
              type="button"
              aria-label={t("composer.shellMode")}
              title={t("composer.shellModeHint")}
              onClick={() => {
                setShell(false);
                textRef.current?.focus({ preventScroll: true });
              }}
              className="flex h-7 shrink-0 items-center gap-1 rounded-lg px-1.5 text-xs text-command hover:bg-accent"
            >
              <Terminal className="size-4" aria-hidden />
              <span className="hidden @[24rem]:inline">{t("composer.shellMode")}</span>
            </button>
          ) : undefined
        }
        tools={
          !noMode &&
          (approvalMode || !noPickers) && (
            <ModeSelect info={info} onSet={onSet} approvalMode={approvalMode} approvalHint={approvalHint} onApprovalMode={onApprovalMode} compact />
          )
        }
        actions={
          <>
            {info && ctxPct != null && (
              <ContextMeter
                info={info}
                pct={ctxPct}
                session={scope}
                onCompact={supportsCompaction ? handleCompact : undefined}
                onHandoff={onHandoff ? handleHandoff : undefined}
                compactDisabled={disabled || busy}
              />
            )}
            {/* The side chat keeps the main session's model and effort: changing them would drop the prompt cache it shares */}
            {!noPickers && <ModelSelect agent={agent} info={info} onSet={onSet} align="end" />}
            {stopMode ? (
              <button type="button" aria-label={t("composer.stopEsc")} title={t("composer.stopEsc")} onClick={onStop} className={COMPOSER_PRIMARY_BUTTON}>
                <Square className="size-3 fill-current" aria-hidden />
              </button>
            ) : (
              <button
                type="button"
                aria-label={busy && !range ? t("composer.addToQueue") : t("composer.send")}
                title={busy && !range ? t(steer && !command ? "composer.addFollowupHint" : "composer.addToQueueHint") : undefined}
                disabled={!canSend}
                onClick={() => void send()}
                className={COMPOSER_PRIMARY_BUTTON}
              >
                {busy && !range ? <ListPlus className="size-3.5" aria-hidden /> : <ArrowUp className="size-3.5" aria-hidden />}
              </button>
            )}
          </>
        }
      >
        <div className="relative flex min-h-0 min-w-0 grow">
          {(command || shellMode || range) && (
            <CommandLayer text={text} head={head} ghost={command ? ghost : null} textRef={textRef} recipients={range?.tokens ?? null} />
          )}
          <textarea
            ref={textRef}
            aria-label={t("composer.message")}
            rows={1}
            wrap="soft"
            value={text}
            readOnly={sendingToSession}
            placeholder={shellMode ? t("composer.shellPlaceholder") : placeholder}
            onChange={(e) => {
              const value = e.target.value;
              if (onShell && !shell && text === "" && value.startsWith("!")) {
                setShell(true);
                setText(value.slice(1));
              } else updateText(value);
              mention.syncCaret();
              slash.syncCaret();
            }}
            onSelect={() => {
              mention.syncCaret();
              slash.syncCaret();
            }}
            onKeyDown={(e) => {
              // The @-mention list takes ↑↓, ⏎, ⇥ and esc while it is open
              if (mention.onKeyDown(e) || slash.onKeyDown(e)) return;
              if (shellMode && !isImeKey(e) && (e.key === "Escape" || (e.key === "Backspace" && text === ""))) {
                // Back to a normal message
                e.preventDefault();
                setShell(false);
              } else if (isSendKey(e, sendKey)) {
                e.preventDefault();
                void send();
              } else if (e.key === "Escape" && busy && onStop && !isImeKey(e)) {
                // While working, esc interrupts (same as Claude Code)
                e.preventDefault();
                onStop();
              } else if (e.key === "Tab" && e.shiftKey && approvalMode && onApprovalMode) {
                e.preventDefault();
                onApprovalMode(approvalMode === "ask" ? "auto" : "ask");
              } else if (e.key === "Tab" && e.shiftKey && modes.length > 0) {
                e.preventDefault();
                const i = mode ? modes.indexOf(mode) : -1;
                onSet("mode", modes[(i + 1) % modes.length]);
              }
            }}
            onScroll={(e) => {
              const layer = e.currentTarget.previousElementSibling as HTMLElement | null;
              if (layer) layer.scrollTop = e.currentTarget.scrollTop;
            }}
            className={cn(
              "relative min-h-0 min-w-0 w-full grow resize-none overflow-x-hidden bg-transparent outline-none placeholder:text-muted-foreground",
              COMPOSER_TEXT_METRICS,
              COMPOSER_TEXT_WRAP,
              // The layer behind draws the text while a command is recognised; the caret and selection stay here
              (command || shellMode || range) && "text-transparent caret-foreground",
            )}
          />
        </div>
      </AttachBox>
    </div>
  );
});
