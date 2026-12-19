import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  CloudDownload,
  CloudUpload,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  CircleCheck,
  Clock,
  Coins,
  FileDiff,
  Gauge,
  Info,
  ListChecks,
  Mail,
  Reply,
  TriangleAlert,
  X,
  Quote,
} from "lucide-react";
import { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { PLAIN_TEXT } from "@/lib/fields";
import { currentLang, useT, contentLang } from "@/i18n";
import { money, seconds, tokens } from "@/lib/format";
import { isImeKey } from "@/lib/keys";
import { useReducedMotion } from "@/lib/reducedMotion";
import { recipientMentions, sessionAddress, type SessionPeer } from "@/lib/sessionAddress";
import type { SessionDetails, SlashCommand, TurnStats } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { agentName, StatusIcon, statusLabelKey } from "../icons";
import { findMatches, MIN_QUERY } from "@/state/find";
import { splitQuote } from "@/lib/quote";
import { INTERRUPTED, lastConversationItemIndex, type BackgroundTaskResult, type ToolCall, type TranscriptItem, type TurnChanges } from "@/state/transcript";
import { Marked } from "./Marked";
import { resendable, type Attached } from "@/lib/attachments";
import { SentAttachments } from "./Attachments";
import { DelegateCall, isDelegateCall } from "./DelegatedSession";
import { WorkflowCall, WorkflowDone, isWorkflowCall, isWorkflowSender } from "./WorkflowCard";
import { MailCall, isMailCall } from "./MailCall";
import { loadPromptImage } from "../ImagePreview";
import { Markdown } from "./Markdown";
import { ShellBlock } from "./ShellBlock";
import { ActionRow, AskSideButton, CopyButton, EditBox, QuoteButton, SendBackButton, UserActions, Working, workingLabel } from "./MessageActions";
import { BackgroundTaskCall, QuestionCall, SubagentCall, SubagentEventCard, SubagentHandbackCall, ToolCalls } from "./ToolCall";
import { isListed, type State, useStore } from "@/state/store";
import { useHeldSelector } from "@/lib/visibility";
import { commandAt } from "./Slash";
import { SESSION_MENTION } from "./chip";
import { useNow } from "./useNow";

function Stat({ icon: Icon, children, title, className }: { icon: typeof Gauge; children: React.ReactNode; title: string; className?: string }) {
  return (
    <span title={title} className={cn("flex shrink-0 items-center gap-[3px] whitespace-nowrap", className)}>
      <Icon className="size-3 shrink-0" aria-hidden />
      {children}
    </span>
  );
}

/** Time the answer finished. Just the time for today, with the date for other days */
const NOTICE_STYLE = {
  info: { Icon: Info, className: "text-muted-foreground" },
  success: { Icon: CircleCheck, className: "text-working" },
  warning: { Icon: TriangleAlert, className: "text-permission" },
  error: { Icon: CircleAlert, className: "text-error" },
  commit: { Icon: GitCommitHorizontal, className: "text-working" },
  merge: { Icon: GitMerge, className: "text-working" },
  push: { Icon: CloudUpload, className: "text-working" },
  pull: { Icon: CloudDownload, className: "text-working" },
  pull_request: { Icon: GitPullRequest, className: "text-working" },
} as const;

/** Plyfold's own message in the conversation: plain, something that went well, a caution, or a failure. The icon says which */
function Notice({ item }: { item: Extract<TranscriptItem, { kind: "notice" }> }) {
  const { Icon, className } = NOTICE_STYLE[item.level ?? "info"];
  return (
    <p className={cn("m-0 flex gap-2 text-xs whitespace-pre-wrap", className)}>
      <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span className={item.level && item.level !== "info" ? "text-foreground" : undefined}>{item.text}</span>
    </p>
  );
}

/** Local calendar day of a time, as a number that changes at midnight */
const dayOf = (ms: number) => {
  const d = new Date(ms);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
};

type DateFormatters = {
  relative: Intl.RelativeTimeFormat;
  daySameYear: Intl.DateTimeFormat;
  dayOtherYear: Intl.DateTimeFormat;
  hhmm: Intl.DateTimeFormat;
  fullTime: Intl.DateTimeFormat;
};

const DATE_FORMATTERS = new Map<string, DateFormatters>();

function dateFormatters(lang: string): DateFormatters {
  let cached = DATE_FORMATTERS.get(lang);
  if (!cached) {
    cached = {
      relative: new Intl.RelativeTimeFormat(lang, { numeric: "auto" }),
      daySameYear: new Intl.DateTimeFormat(lang, { month: "long", day: "numeric", weekday: "short" }),
      dayOtherYear: new Intl.DateTimeFormat(lang, { year: "numeric", month: "long", day: "numeric", weekday: "short" }),
      hhmm: new Intl.DateTimeFormat(lang, { hour: "2-digit", minute: "2-digit", hour12: false }),
      fullTime: new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "medium" }),
    };
    DATE_FORMATTERS.set(lang, cached);
  }
  return cached;
}

/** Today and yesterday by name, else the date (with the year when it is not this one) */
function dayLabel(ms: number): string {
  const fmt = dateFormatters(currentLang());
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0 || days === 1) {
    // "today" stands alone as a label, so it starts with a capital where the language has one
    const word = fmt.relative.format(-days, "day");
    return word.charAt(0).toLocaleUpperCase(currentLang()) + word.slice(1);
  }
  const sameYear = new Date(ms).getFullYear() === new Date().getFullYear();
  return (sameYear ? fmt.daySameYear : fmt.dayOtherYear).format(ms);
}

/** A divider where the day changes, like the date stamps in a chat app */
function TimeDivider({ at }: { at: number }) {
  return (
    <div className="flex items-center gap-3 py-1 text-xs text-muted-foreground">
      <span className="h-px grow bg-border" />
      <time dateTime={new Date(at).toISOString()}>{dayLabel(at)}</time>
      <span className="h-px grow bg-border" />
    </div>
  );
}

/** A time of day (24-hour, no seconds) */
const hhmm = (ms: number) => dateFormatters(currentLang()).hhmm.format(ms);
const fullTime = (ms: number) => dateFormatters(currentLang()).fullTime.format(ms);

/** When a message was sent: beside its bubble, on hover (or always with the turn stats setting) */
function SentAt({ at }: { at: number }) {
  const always = useStore((s) => s.settings.turn_stats_always === true);
  return (
    <time
      dateTime={new Date(at).toISOString()}
      title={fullTime(at)}
      className={cn(
        "shrink-0 pb-1.5 font-mono text-xs text-muted-foreground tabular",
        !always && "opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 motion-reduce:transition-none",
      )}
    >
      {hhmm(at)}
    </time>
  );
}

/**
 * A turn that used no tokens at all: a command the agent answers by itself, without the model (/usage, /context…).
 * Only when the agent reports usage; without it nothing is known
 */
export function usedNoTokens(stats: TurnStats | null): boolean {
  const u = stats?.usage;
  return !!u && u.input + u.cached_read + u.cached_write + u.output === 0;
}

/** The time taken so far, counted from the start of the turn and updated every tenth of a second */
function LiveElapsed({ startedAt, elapsedMs, title }: { startedAt: number; elapsedMs: number; title: string }) {
  const now = useNow(true, startedAt);
  return (
    <Stat icon={Clock} title={title}>
      {seconds(Math.max(elapsedMs, now - startedAt))}
    </Stat>
  );
}

const LiveTurnStats = memo(function LiveTurnStats({ sessionId, writing }: { sessionId: string; writing: boolean }) {
  // Held while the tab is hidden, so a background stream does not redraw it
  const live = useStore(useHeldSelector((s: State) => s.liveTurns[sessionId]));
  if (!live) return null;
  return (
    <TurnStatsRow
      startedAt={live.started_at_ms}
      stats={{
        usage: null,
        elapsed_ms: live.elapsed_ms,
        ttft_ms: live.ttft_ms,
        tokens_per_sec: writing ? live.est_tokens_per_sec : null,
        estimated: true,
      }}
    />
  );
});

export function TurnStatsRow({
  stats,
  cost,
  error,
  stopReason,
  actions,
  showMissingRate = false,
  startedAt,
  endedAt,
  changes,
}: {
  stats: TurnStats | null;
  /** What the turn changed in the session's folder */
  changes?: TurnChanges;
  showMissingRate?: boolean;
  /** Start time of a turn still in progress */
  startedAt?: number;
  /** When the turn ended (ms): shown at the left, before the buttons, without an icon, so it reads apart from the time taken */
  endedAt?: number | null;
  cost?: string;
  error?: string | null;
  stopReason?: string | null;
  /** The answer's buttons (copy…), on the left of the numbers */
  actions?: React.ReactNode;
}) {
  const t = useT();
  const openChanges = useContext(TurnChangesContext);
  const always = useStore((s) => s.settings.turn_stats_always === true);
  if (error) return <p className="text-xs text-error">{error}</p>;
  // The time, the numbers and what the turn changed wait for the pointer (or focus) on the answer, unless the turn is
  // still going or the setting keeps them in view
  const onHover =
    !always && startedAt == null
      ? "opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 motion-reduce:transition-none"
      : undefined;
  const changed = changes && openChanges && (
    <button
      type="button"
      onClick={() => openChanges(changes)}
      title={t("transcript.openTurnChanges")}
      aria-label={t("transcript.openTurnChanges")}
      className={cn("flex h-6 items-center gap-1.5 rounded-md px-1.5 hover:bg-accent hover:text-foreground", onHover)}
    >
      <FileDiff className="size-3.5" aria-hidden />
      <span>{changes.files}</span>
      <span className="text-working">+{changes.added}</span>
      <span className="text-error">−{changes.removed}</span>
    </button>
  );
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono text-xs text-muted-foreground tabular">
      {(endedAt || actions || changed) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {endedAt ? (
            <time dateTime={new Date(endedAt).toISOString()} title={fullTime(endedAt)} className={cn("whitespace-nowrap", onHover)}>
              {hhmm(endedAt)}
            </time>
          ) : null}
          {actions}
          {changed}
        </div>
      )}
      <div className={cn("ml-auto flex w-max max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1 empty:hidden", onHover)}>
        {stats?.tokens_per_sec != null || showMissingRate ? (
          <Stat icon={Gauge} title={stats?.estimated && !showMissingRate ? t("transcript.tokPerSecEstimated") : t("transcript.tokPerSec")}>
            {stats?.tokens_per_sec == null ? "-" : `${stats.estimated ? "~" : ""}${Math.round(stats.tokens_per_sec)} tok/s`}
          </Stat>
        ) : null}
        {stats?.usage && (
          <>
            <Stat icon={ArrowUp} title={t("transcript.inputTokens")}>
              {tokens(stats.usage.input + stats.usage.cached_read + stats.usage.cached_write)}
            </Stat>
            <Stat icon={ArrowDown} title={t("transcript.outputTokens")}>
              {tokens(stats.usage.output)}
            </Stat>
          </>
        )}
        {cost && (
          <Stat icon={Coins} title={t("transcript.turnCost")}>
            {cost}
          </Stat>
        )}
        {startedAt != null ? (
          <LiveElapsed startedAt={startedAt} elapsedMs={stats?.elapsed_ms ?? 0} title={t("transcript.elapsed")} />
        ) : stats && stats.elapsed_ms > 0 ? (
          <Stat icon={Clock} title={t("transcript.elapsed")}>
            {seconds(stats.elapsed_ms)}
          </Stat>
        ) : null}
      </div>
      {/* How the turn ended stays in view */}
      {stopReason === "cancelled" && <span>{t("transcript.stopped")}</span>}
      {stopReason === INTERRUPTED && <span>{t("transcript.interrupted")}</span>}
    </div>
  );
}

const Thought = memo(function Thought({ text }: { text: string }) {
  const t = useT();
  // Settings → Thinking: start expanded or collapsed
  const [open, setOpen] = useState(() => useStore.getState().settings.thoughts_expanded === true);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} aria-hidden />
        {t("transcript.thought")}
      </button>
      {/* Thinking is written in Markdown like answers (lists, emphasis, code); shown small and muted, headings
          included, so it stays a side note */}
      {open && (
        <div className="mt-1 border-l pl-3 text-xs leading-relaxed text-muted-foreground [&_:is(h3,h4,h5,h6)]:text-xs [&_:is(h3,h4,h5,h6)]:text-foreground/80">
          <Markdown text={text} />
        </div>
      )}
    </div>
  );
});

/** A sent message, with a slash command at its start in blue */
function CommandText({ text, commands }: { text: string; commands: SlashCommand[] }) {
  const command = commandAt(text, commands);
  if (!command) return <>{text}</>;
  const head = command.name.length + 1;
  return (
    <>
      <span className="text-command">{text.slice(0, head)}</span>
      {text.slice(head)}
    </>
  );
}

/** A message to another session, with each mention of it in the text shown as the session (a slash command still leads) */
function MentionText({ text, recipient, commands }: { text: string; recipient: SessionPeer; commands: SlashCommand[] }) {
  const tokens = recipientMentions(text, [{ id: recipient.id, address: sessionAddress(recipient) }])?.tokens ?? [];
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const token of tokens) {
    const before = text.slice(at, token.start);
    parts.push(at === 0 ? <CommandText key={`t${at}`} text={before} commands={commands} /> : before);
    parts.push(<SessionMention key={`m${token.start}`} peer={recipient} />);
    at = token.end;
  }
  parts.push(at === 0 ? <CommandText key="rest" text={text} commands={commands} /> : text.slice(at));
  return <>{parts}</>;
}

const PROMPT_PREVIEW_LINES = 16;

function UserPrompt({
  text,
  recipient,
  commands,
  query,
  active,
  expanded,
  setExpanded,
}: {
  text: string;
  recipient?: SessionPeer;
  commands: SlashCommand[];
  query: string;
  active: number | null;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
}) {
  const tr = useT();
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const revealingMatch = active !== null;
  // A side-chat question carries the answer it is about: shown as a card (not while finding, so matches line up with the text)
  const split = query ? null : splitQuote(text);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const open = expanded || revealingMatch;
  const mentioned = !!recipient && !!recipientMentions(text, [{ id: recipient.id, address: sessionAddress(recipient) }]);

  useLayoutEffect(() => {
    const el = content.current;
    if (!el) return;
    const measure = () => {
      const limit = PROMPT_PREVIEW_LINES * parseFloat(getComputedStyle(el).lineHeight);
      setLong(el.getBoundingClientRect().height > limit + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, recipient]);

  return (
    <div className="min-w-0 rounded-[10px] bg-muted px-3 py-1.5">
      {long && !revealingMatch && (
        <button
          type="button"
          aria-controls={id}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="mb-1 flex items-center gap-1 rounded-md py-0.5 text-xs text-muted-foreground hover:text-foreground"
        >
          {expanded ? <ChevronUp className="size-3.5" aria-hidden /> : <ChevronDown className="size-3.5" aria-hidden />}
          {tr(expanded ? "transcript.foldPrompt" : "transcript.expandPrompt")}
        </button>
      )}
      <div
        id={id}
        lang={contentLang(text)}
        className="overflow-hidden leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] select-text"
        style={open ? undefined : { maxHeight: `${PROMPT_PREVIEW_LINES}lh` }}
      >
        <div ref={content}>
          {/* The leading address is not part of what was sent: show it, unless the text already names the session */}
          {recipient && !mentioned && (
            <>
              <SessionMention peer={recipient} />{" "}
            </>
          )}
          {split && (
            <button
              type="button"
              aria-expanded={quoteOpen}
              onClick={() => setQuoteOpen(!quoteOpen)}
              className="mb-1.5 flex w-full items-start gap-2 rounded-md border-l-2 bg-background/60 px-2 py-1 text-left text-xs text-muted-foreground"
            >
              <Quote className="mt-0.5 size-3 shrink-0" aria-hidden />
              <span className={cn("min-w-0 grow", !quoteOpen && "line-clamp-3")}>{split.quote}</span>
            </button>
          )}
          {query ? (
            <Marked text={text} query={query} active={active} />
          ) : recipient && mentioned ? (
            <MentionText text={split ? split.rest : text} recipient={recipient} commands={commands} />
          ) : (
            <CommandText text={split ? split.rest : text} commands={commands} />
          )}
        </div>
      </div>
    </div>
  );
}

/** `compact` keeps it on one line, cut short, for a header row that has other things beside it */
function SessionMention({ peer, compact = false }: { peer: SessionPeer; compact?: boolean }) {
  const tr = useT();
  const record = useStore((s) => {
    const view = s.sessions[peer.id];
    return view && isListed(view) ? view.record : null;
  });
  const text = `@${sessionAddress(peer)}`;
  const className = cn(SESSION_MENTION, compact ? "block max-w-[40%] shrink-0 truncate whitespace-nowrap" : "min-w-0 wrap-anywhere");
  if (record === null) {
    return (
      <span data-session-mention className={className}>
        {text}
      </span>
    );
  }
  const label = tr("transcript.openMentionedSession", { title: record.title });
  const folder = (record.worktree_path ?? record.repo_path)?.split(/[\\/]/).filter(Boolean).pop();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-session-mention
          aria-label={label}
          className={cn(
            className,
            !compact && "inline",
            "cursor-pointer text-left hover:bg-muted focus-visible:outline focus-visible:-outline-offset-1 focus-visible:outline-ring",
          )}
          onClick={() => void useStore.getState().openInPane(peer.id).catch(console.error)}
        >
          {text}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="flex max-w-80 flex-col gap-0.5">
        <span className="font-medium wrap-anywhere">{record.title}</span>
        <span className="flex items-center gap-1.5">
          <StatusIcon status={record.status} chat={record.chat} className="size-3" />
          {tr(statusLabelKey(record.status, record.chat))}
        </span>
        <span className="opacity-80">
          {agentName(record.agent)} · {record.profile}
        </span>
        {(record.branch || folder) && <span className="font-mono opacity-80 wrap-anywhere">{record.branch ?? folder}</span>}
        <span className="opacity-80">{tr("transcript.mentionUpdated", { time: fullTime(record.updated_at) })}</span>
        <span className="opacity-60">{label}</span>
      </TooltipContent>
    </Tooltip>
  );
}

/** A message to or from another session, folded like a tool call: who and when on the header, the text on opening */
function SessionMessage({
  icon: Icon,
  label,
  peer,
  at,
  text,
  kind,
  query,
  active,
}: {
  icon: typeof Mail;
  label: string;
  peer: SessionPeer;
  at: number | null;
  text: string;
  kind: string;
  query: string;
  active: number | null;
}) {
  const [expanded, setExpanded] = useState(false);
  // The match being looked at may be in the text, which is folded until then
  const open = expanded || active !== null;
  const preview = text.replace(/\s+/g, " ").trim();
  // The same frame as a run of tool calls
  return (
    <div data-session-event={kind} className="w-full min-w-0 overflow-hidden rounded-[10px] border bg-card text-xs">
      <div className="flex min-w-0 items-center gap-x-2 px-2.5 py-2 hover:bg-accent/50">
        <button
          type="button"
          aria-expanded={open}
          disabled={!text}
          onClick={() => setExpanded(!open)}
          className="flex min-w-0 grow items-center gap-x-2 text-left text-muted-foreground"
        >
          <ChevronRight className={cn("size-3.5 shrink-0", open && "rotate-90", !text && "invisible")} aria-hidden />
          <Icon className="size-3.5 shrink-0" aria-hidden />
          <span className="shrink-0">{label}</span>
          {!open && preview && <span className="min-w-0 truncate">{preview}</span>}
        </button>
        <SessionMention peer={peer} compact />
        {at != null && (
          <time dateTime={new Date(at).toISOString()} title={fullTime(at)} className="shrink-0 font-mono text-muted-foreground tabular">
            {hhmm(at)}
          </time>
        )}
      </div>
      {open && text && (
        <p lang={contentLang(text)} className="m-0 border-t px-3 py-2 wrap-anywhere whitespace-pre-wrap select-text">
          {query ? <Marked text={text} query={query} active={active} /> : text}
        </p>
      )}
    </div>
  );
}

function SessionReceived({
  item,
  query,
  active,
  sessionId,
}: {
  item: Extract<TranscriptItem, { kind: "session_received" }>;
  query: string;
  active: number | null;
  sessionId?: string;
}) {
  const tr = useT();
  if (item.reply && isWorkflowSender(item.sender) && !query) return <WorkflowDone sessionId={sessionId} peer={item.sender} text={item.text} at={item.at} />;
  return (
    <SessionMessage
      icon={item.reply ? Reply : Mail}
      label={tr(item.reply ? "transcript.sessionReplyReceived" : "transcript.sessionMessageReceived")}
      peer={item.sender}
      at={item.at}
      text={item.text}
      kind={item.reply ? "reply" : "request"}
      query={query}
      active={active}
    />
  );
}

/**
 * Scroll to the bottom. When new output arrives below while it is shown, its dot pops in and the arrow dips once
 * (no looping)
 */
function ToBottomButton({ unseen, label, title, onClick }: { unseen: boolean; label: string; title: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      onClick={onClick}
      className="relative flex size-8 items-center justify-center rounded-full border bg-card text-muted-foreground shadow-[0_4px_12px_rgba(0,0,0,.45)] hover:bg-accent hover:text-foreground"
    >
      <span
        key={unseen ? "new" : "idle"}

        className="flex"
      >
        <ArrowDown className="size-4" aria-hidden />
      </span>

      {unseen && (
        <span
          key="dot"
          aria-hidden

          className="absolute top-0.5 right-0.5 size-2 rounded-full border-2 border-card bg-foreground"
        />
      )}
    </button>
  );
}

/**
 * Tool calls that follow one another share a summary; any other item (a message, thinking, a plan) ends the run, so each
 * summary sits where those calls happened in the conversation.
 */
const NO_COMMANDS: SlashCommand[] = [];
export type ToolGroup = {
  kind: "tools";
  itemIndex: number;
  tools: { tool: ToolCall; itemIndex: number }[];
  /** Background tasks that finished while this run of calls was the latest thing in the turn */
  tasks: { task: BackgroundTaskResult; itemIndex: number }[];
  /** A single delegate call (Plyfold's delegate tool), shown as the delegated session's card */
  delegate?: boolean;
  /** A single run_workflow call, shown as the workflow's card */
  workflow?: boolean;
  /** A single send_message call, shown as the message's card */
  mail?: boolean;
};
type NonToolBlock = Exclude<TranscriptItem, ToolCall> & { itemIndex: number };
const blockCache = new WeakMap<TranscriptItem, NonToolBlock>();

export function groupTools(items: TranscriptItem[]): ((TranscriptItem & { itemIndex: number }) | ToolGroup)[] {
  const grouped: ((TranscriptItem & { itemIndex: number }) | ToolGroup)[] = [];
  let group: ToolGroup | undefined;
  for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
    const item = items[itemIndex];
    if (item.kind === "tool" && isDelegateCall(item)) {
      group = undefined;
      grouped.push({ kind: "tools", itemIndex, tools: [{ tool: item, itemIndex }], tasks: [], delegate: true });
    } else if (item.kind === "tool" && isWorkflowCall(item)) {
      group = undefined;
      grouped.push({ kind: "tools", itemIndex, tools: [{ tool: item, itemIndex }], tasks: [], workflow: true });
    } else if (item.kind === "tool" && isMailCall(item)) {
      group = undefined;
      grouped.push({ kind: "tools", itemIndex, tools: [{ tool: item, itemIndex }], tasks: [], mail: true });
    } else if (item.kind === "tool") {
      if (!group) {
        group = { kind: "tools", itemIndex, tools: [], tasks: [] };
        grouped.push(group);
      }
      group.tools.push({ tool: item, itemIndex });
    } else if (item.kind === "background_result" && group) {
      group.tasks.push({ task: item, itemIndex });
    } else {
      group = undefined;
      let cached = blockCache.get(item);
      if (!cached || cached.itemIndex !== itemIndex) {
        cached = { ...item, itemIndex } as NonToolBlock;
        blockCache.set(item, cached);
      }
      grouped.push(cached);
    }
  }
  return grouped;
}

type Block = ReturnType<typeof groupTools>[number];

/** Whether two blocks show the same thing (tool groups are rebuilt on each call, so compare their tool refs) */
function sameBlock(a: Block, b: Block): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.itemIndex !== b.itemIndex) return false;
  if (a.kind === "tools" && b.kind === "tools") {
    if (a.tools.length !== b.tools.length || a.tasks.length !== b.tasks.length) return false;
    for (let k = 0; k < a.tasks.length; k++) {
      if (a.tasks[k].task !== b.tasks[k].task || a.tasks[k].itemIndex !== b.tasks[k].itemIndex) return false;
    }
    for (let k = 0; k < a.tools.length; k++) {
      if (a.tools[k].tool !== b.tools[k].tool || a.tools[k].itemIndex !== b.tools[k].itemIndex) return false;
    }
    return true;
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const keys = Object.keys(x);
  if (keys.length !== Object.keys(y).length) return false;
  for (const key of keys) {
    if (!Object.is(x[key], y[key])) return false;
  }
  return true;
}

/**
 * Turns far from the view are not rendered: a box of the height they last had stands in for them. A long session has
 * thousands of blocks, and the browser (WebKit in particular) spends its time on all of them whenever the width changes.
 */
interface LazyApi {
  /** Calls `onNear` when the box comes within reach of the view (and again when it leaves) */
  watch(el: HTMLElement, onNear: (near: boolean) => void): () => void;
  /** The height to hold for a turn that is not rendered */
  height(key: number): number;
}
const LazyContext = createContext<LazyApi | null>(null);
/** Whether the view follows new output, and the way it catches up with the end */
interface Stick {
  pinned(): boolean;
  follow(): void;
}
/** Opens what a turn changed (absent where the conversation has no folder to read it from) */
const TurnChangesContext = createContext<((changes: TurnChanges) => void) | null>(null);
/** How far outside the view (in px, each way) turns are kept rendered: about two screens */
const NEAR = 1500;
const DEFAULT_HEIGHT = 400;
/** Within this many px of the end counts as being at the end (the same rule that makes the view follow new output) */
const NEAR_END = 48;
/** How quickly following catches up with new output: the time constant of the glide, in ms */
const FOLLOW_MS = 75;
const CAN_LAZY = typeof IntersectionObserver !== "undefined" && typeof ResizeObserver !== "undefined";

function useLazyApi(root: HTMLElement | null, stick: Stick): LazyApi | null {
  const entry = useMemo(() => {
    if (!root || !CAN_LAZY) return null;
    const callbacks = new Map<Element, (near: boolean) => void>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) callbacks.get(e.target)?.(e.isIntersecting);
      },
      { root, rootMargin: `${NEAR}px 0px` },
    );
    const heights = new Map<number, number>();
    const average = () => {
      if (heights.size === 0) return DEFAULT_HEIGHT;
      let sum = 0;
      for (const h of heights.values()) sum += h;
      return Math.round(sum / heights.size);
    };
    let tuned = DEFAULT_HEIGHT;
    // The turn at the top of the view is the anchor: whatever changes height around it, after layout it is put back
    // where it was. (Adding up the changes is not enough: the browser also moves scrollTop itself when the content
    // shrinks below the view, and the two would be counted twice.) At the very end the view stays at the end instead
    let anchor: HTMLElement | null = null;
    let offset = 0;
    let markFrame = 0;
    const turnAt = (box: DOMRect, y: number) => {
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + y)?.closest<HTMLElement>("[data-key]");
      return hit && callbacks.has(hit) ? hit : null;
    };
    // When the top of the view is a gap between turns (or something laid over them), the turn under the line is found
    // by its box. Keeping an old anchor instead would hold a turn far above the view in place, and every height that
    // changes between it and the view would move what is being read
    const turnUnder = (line: number) => {
      let best: HTMLElement | null = null;
      let bestTop = -Infinity;
      for (const el of callbacks.keys() as IterableIterator<HTMLElement>) {
        const r = el.getBoundingClientRect();
        if (r.top <= line && r.top > bestTop) {
          best = el;
          bestTop = r.top;
        }
      }
      return best;
    };
    const mark = () => {
      if (markFrame) {
        cancelAnimationFrame(markFrame);
        markFrame = 0;
      }
      const box = root.getBoundingClientRect();
      const line = box.top + 8;
      const r = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
      if (!r || r.top > line || r.bottom <= line) anchor = turnAt(box, 8) ?? turnAt(box, 40) ?? turnAt(box, 90) ?? turnUnder(line);
      if (anchor?.isConnected) offset = anchor.getBoundingClientRect().top - box.top;
    };
    const scheduleMark = () => {
      if (markFrame) return;
      markFrame = requestAnimationFrame(() => {
        markFrame = 0;
        mark();
      });
    };
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const el = e.target as HTMLElement;
        const h = e.borderBoxSize?.[0]?.blockSize ?? e.contentRect.height;
        if (el.dataset.shown === "1") heights.set(Number(el.dataset.key), h);
      }
      // Turns never seen yet stand in with the average of those that were: the length of the scrollbar settles quickly
      const avg = average();
      const pendingHeights: HTMLElement[] = [];
      if (Math.abs(avg - tuned) > tuned * 0.05) {
        tuned = avg;
        for (const el of callbacks.keys() as IterableIterator<HTMLElement>) {
          if (el.dataset.shown !== "0" || heights.has(Number(el.dataset.key))) continue;
          pendingHeights.push(el);
        }
      }
      for (const el of pendingHeights) el.style.height = `${avg}px`;
      if (stick.pinned()) stick.follow();
      else if (anchor?.isConnected) {
        const moved = anchor.getBoundingClientRect().top - root.getBoundingClientRect().top - offset;
        if (Math.abs(moved) > 0.5) root.scrollTop += moved;
      }
      mark();
    });
    const api: LazyApi = {
      watch(el, onNear) {
        callbacks.set(el, onNear);
        io.observe(el);
        ro.observe(el);
        return () => {
          callbacks.delete(el);
          io.unobserve(el);
          ro.unobserve(el);
        };
      },
      height(key) {
        return heights.get(key) ?? average();
      },
    };
    const dispose = () => {
      if (markFrame) {
        cancelAnimationFrame(markFrame);
        markFrame = 0;
      }
      io.disconnect();
      ro.disconnect();
      callbacks.clear();
      heights.clear();
      anchor = null;
    };
    return { api, mark, scheduleMark, dispose };
    // `stick` reads refs and keeps its identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root]);

  useEffect(() => {
    if (!entry || !root) return;
    root.addEventListener("scroll", entry.scheduleMark, { passive: true });
    entry.mark();
    return () => {
      root.removeEventListener("scroll", entry.scheduleMark);
      entry.dispose();
    };
  }, [entry, root]);

  return entry?.api ?? null;
}

interface SegmentProps {
  /** When the turn began, if it came hours after the one before it (or it is the first): a divider is drawn above it */
  dividerAt?: number | null;
  /** One turn: a user message and what followed it (or the items before the first message) */
  blocks: Block[];
  isLast: boolean;
  /** Rendered from the start (the turns at the end, where the view opens) */
  eager: boolean;
  /** Kept rendered wherever it is (it holds the find match or the message being edited) */
  pinned: boolean;
  /** The turn is being worked on (only ever true for the last segment) */
  live: boolean;
  streaming: boolean;
  busy: boolean;
  lastItem: number;
  editing: number | null;
  setEditing: (index: number | null) => void;
  finding: boolean;
  query: string;
  currentItem: number | null;
  currentOccurrence: number | null;
  permissionTool?: string;
  commands: SlashCommand[];
  base?: string;
  sessionId?: string;
  onResend?: (text: string, attachments: Attached[]) => void;
  onQuote?: { label: string; run: (text: string) => void };
  onSendBack?: { label: string; run: (text: string) => void };
}

// A local command (no tokens either way) has nothing to report; a stop or an error still shows
const showStats = (b: Extract<TranscriptItem, { kind: "stats" }>) =>
  !!b.error || !!b.changes || b.stopReason === "cancelled" || b.stopReason === INTERRUPTED || !usedNoTokens(b.stats);

/**
 * One turn of the conversation. Memoised, so a turn that did not change is not rendered again while the last one streams
 * or while the input is typed in; and it is one box for the browser's content-visibility, so the turns that are scrolled
 * out of view cost no layout (a long session has thousands of blocks).
 */
const Segment = memo(
  function Segment({
    dividerAt,
    blocks,
    isLast,
    eager,
    pinned,
    live,
    streaming,
    busy,
    lastItem,
    editing,
    setEditing,
    finding,
    query,
    currentItem,
    currentOccurrence,
    permissionTool,
    commands,
    base,
    sessionId,
    onResend,
    onQuote,
    onSendBack,
  }: SegmentProps) {
    const tr = useT();
    // Only a main session has a side chat to ask in (not a side chat, a review, or a subagent)
    const canAsk = useStore((s) => {
      const record = sessionId ? s.sessions[sessionId]?.record : undefined;
      return !!record && !record.side_of && !record.review;
    });
    const lazy = useContext(LazyContext);
    const ref = useRef<HTMLDivElement>(null);
    const key = blocks[0].itemIndex;
    const [near, setNear] = useState(eager);
    const [promptExpanded, setPromptExpanded] = useState(false);
    // Without IntersectionObserver (tests, server rendering) everything is rendered. The observer exists a moment after
    // the first render; until then only the turns at the end are, so the view does not open on a screenful of the wrong height
    const shown = !CAN_LAZY || near || pinned || isLast;
    useEffect(() => {
      const el = ref.current;
      if (!lazy || !el) return;
      return lazy.watch(el, setNear);
    }, [lazy]);
    const find = { query };
    const current = currentItem == null ? undefined : { itemIndex: currentItem, occurrence: currentOccurrence ?? 0 };
    const occurrenceIn = (itemIndex: number) => (current?.itemIndex === itemIndex ? current.occurrence : null);
    // Only the last answer of a finished turn gets actions and turn statistics.
    const statsOf = new Map<number, Extract<TranscriptItem, { kind: "stats" }>>();
    const attached = new Set<number>();
    const finalAnswers = new Set<number>();
    let lastAgent: number | null = null;
    blocks.forEach((block, index) => {
      if (block.kind === "user" || block.kind === "session_received") {
        if (lastAgent !== null) finalAnswers.add(lastAgent);
        lastAgent = null;
      } else if (block.kind === "agent") {
        lastAgent = index;
      } else if (block.kind === "stats") {
        if (lastAgent !== null) finalAnswers.add(lastAgent);
        if (!block.error && lastAgent !== null) {
          statsOf.set(lastAgent, block);
          attached.add(index);
        }
        lastAgent = null;
      }
    });
    if (!live && lastAgent !== null) finalAnswers.add(lastAgent);
    return (
      <div
        ref={ref}
        data-key={key}
        data-shown={shown ? "1" : "0"}
        className="flex shrink-0 flex-col gap-3"
        style={shown ? undefined : { height: lazy?.height(key) ?? DEFAULT_HEIGHT }}
      >
        {dividerAt != null && <TimeDivider at={dividerAt} />}
        {shown &&
          blocks.map((b, i) => {
            switch (b.kind) {
              case "user": {
                const resend = async (text: string) => {
                  const attachments = await resendable(b.attachments ?? [], loadPromptImage);
                  if (b.recipient && sessionId) {
                    void useStore.getState().sendToSession(sessionId, b.recipient.id, text, attachments);
                  } else {
                    onResend?.(text, attachments);
                  }
                };
                return (
                  <div
                    key={b.itemIndex}
                    data-find-item={b.itemIndex}
                    className={cn("group flex flex-col items-end gap-1.5 self-end", editing === b.itemIndex ? "w-[78%]" : "max-w-[78%]")}
                  >
                    {b.attachments && <SentAttachments items={b.attachments} />}
                    {editing === b.itemIndex ? (
                      <EditBox
                        initial={b.text}

                        onCancel={() => setEditing(null)}
                        onSend={(t) => {
                          setEditing(null);
                          void resend(t);
                        }}
                      />
                    ) : (
                      <>
                        {(b.text || b.recipient) && (
                          <div className="flex max-w-full min-w-0 items-end gap-2 self-end">
                            {b.at ? <SentAt at={b.at} /> : null}
                            <UserPrompt
                              text={b.text}
                              recipient={b.recipient}
                              commands={commands}
                              query={finding ? find.query : ""}
                              active={finding ? occurrenceIn(b.itemIndex) : null}
                              expanded={promptExpanded}
                              setExpanded={setPromptExpanded}
                            />
                          </div>
                        )}
                        {onResend && <UserActions text={b.text} busy={busy} onEdit={() => setEditing(b.itemIndex)} onResend={() => void resend(b.text)} />}
                      </>
                    )}
                  </div>
                );
              }
              case "session_received":
                return (
                  <div key={b.itemIndex} data-find-item={b.itemIndex}>
                    <SessionReceived item={b} query={finding ? query : ""} active={occurrenceIn(b.itemIndex)} sessionId={sessionId} />
                  </div>
                );
              case "agent": {
                const actions = (
                  <ActionRow align="start">
                    <CopyButton text={b.text} />
                    {canAsk && sessionId && (
                      <AskSideButton text={b.text} label={tr("side.ask")} onAsk={(text) => void useStore.getState().askSideChat(sessionId, text)} />
                    )}
                    {onQuote && <QuoteButton text={b.text} label={onQuote.label} onQuote={onQuote.run} />}
                    {onSendBack && <SendBackButton text={b.text} label={onSendBack.label} onSend={onSendBack.run} />}
                  </ActionRow>
                );
                const st = statsOf.get(i);
                return (
                  <div key={b.itemIndex} data-find-item={b.itemIndex} className="group flex flex-col gap-0.5">
                    <Markdown
                      text={b.text}
                      streaming={streaming && b.itemIndex === lastItem}
                      base={base}
                      needle={finding ? find.query : undefined}
                      activeOccurrence={occurrenceIn(b.itemIndex)}
                    />
                    {finalAnswers.has(i) &&
                      (st && showStats(st) ? (
                        <TurnStatsRow
                          stats={st.stats}
                          stopReason={st.stopReason}
                          cost={undefined}
                          actions={actions}
                          endedAt={st.endedAt}
                          changes={st.changes}
                        />
                      ) : (
                        actions
                      ))}
                  </div>
                );
              }
              case "thought":
                return <Thought key={b.itemIndex} text={b.text} />;
              case "tools":
                if (b.delegate) return <DelegateCall key={b.itemIndex} tool={b.tools[0].tool} parentId={sessionId} />;
                if (b.workflow) return <WorkflowCall key={b.itemIndex} tool={b.tools[0].tool} parentId={sessionId} />;
                if (b.mail) return <MailCall key={b.itemIndex} tool={b.tools[0].tool} sessionId={sessionId} />;
                return (
                  <div key={b.itemIndex} className="flex flex-col gap-3">
                    <ToolCalls
                      tools={b.tools}
                      tasks={b.tasks}
                      permissionTool={typeof permissionTool === "string" ? permissionTool : undefined}
                      find={finding ? { query: find.query, activeItem: current?.itemIndex ?? null, activeOccurrence: current?.occurrence ?? null } : undefined}
                    />
                  </div>
                );
              case "plan":
                return (
                  <div key={b.itemIndex} className="rounded-[10px] border bg-card px-3 py-2">
                    <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
                      <ListChecks className="size-3.5" aria-hidden />
                      {tr("transcript.plan")}
                    </div>
                    {b.entries.map((e, k) => (
                      <div key={k} className={cn("text-xs leading-6", e.status === "completed" && "text-muted-foreground line-through")}>
                        {e.content}
                      </div>
                    ))}
                  </div>
                );
              case "stats":
                return (
                  <div key={b.itemIndex} className="group flex flex-col gap-3">
                    {/* Shown under the answer when there is one (see statsOf) */}
                    {!attached.has(i) && showStats(b) && (
                      <TurnStatsRow stats={b.stats} error={b.error} stopReason={b.stopReason} cost={undefined} endedAt={b.endedAt} changes={b.changes} />
                    )}
                    {!(isLast && i === blocks.length - 1) && <div className="h-px bg-border" />}
                  </div>
                );
              case "shell":
                return (
                  <div key={b.itemIndex} data-find-item={b.itemIndex}>
                    <ShellBlock item={b} sessionId={sessionId} />
                  </div>
                );
              case "notice":
                return <Notice key={b.itemIndex} item={b} />;
              case "background_result":
                return <BackgroundTaskCall key={b.itemIndex} result={b} />;
              case "question":
                return (
                  <QuestionCall
                    key={b.itemIndex}
                    item={b}
                    itemIndex={b.itemIndex}
                    query={finding ? find.query : undefined}
                    active={finding ? occurrenceIn(b.itemIndex) : null}
                  />
                );
              case "subagent":
                return (
                  <SubagentCall
                    key={b.itemIndex}
                    item={b}
                    itemIndex={b.itemIndex}
                    sessionId={sessionId}
                    query={finding ? find.query : undefined}
                    active={finding ? occurrenceIn(b.itemIndex) : null}
                  />
                );
              case "subagent_handback":
                return (
                  <SubagentHandbackCall
                    key={b.itemIndex}
                    item={b}
                    itemIndex={b.itemIndex}
                    base={base}
                    query={finding ? find.query : undefined}
                    active={finding ? occurrenceIn(b.itemIndex) : null}
                  />
                );
              case "subagent_event":
                return (
                  <SubagentEventCard
                    key={b.itemIndex}
                    item={b}
                    liveWaiting={b.event === "waiting" && isLast && i === blocks.length - 1 && busy && !streaming}
                  />
                );
            }
          })}
      </div>
    );
  },
  (a, b) => {
    const keys = Object.keys(a) as (keyof SegmentProps)[];
    for (const key of keys) {
      if (key === "blocks") {
        if (a.blocks === b.blocks) continue;
        if (a.blocks.length !== b.blocks.length || !a.blocks.every((block, k) => sameBlock(block, b.blocks[k]))) return false;
      } else if (!Object.is(a[key], b[key])) return false;
    }
    return true;
  },
);

export function Transcript({
  items: savedItems,
  info,
  streaming,
  busy = streaming,
  startup,
  startingPrompt,
  onResend,
  onQuote,
  onSendBack,
  compact = false,
  commands = NO_COMMANDS,
  base,
  sessionId,
  liveSessionId = sessionId,
  quiet = false,
}: {
  items: TranscriptItem[];
  info: SessionDetails | null;
  streaming: boolean;
  /** The agent is starting (or a stopped session is reopening): shows "Starting" in place of the working line */
  startup?: "starting" | "reopening";
  /** The first prompt, shown at the end of the log while the agent starts, before the engine has recorded it */
  startingPrompt?: TranscriptItem;
  /** Mid-turn (including waiting on a permission prompt). Can't resend mid-turn */
  busy?: boolean;
  /** Send the user's own message (possibly edited) as a new turn */
  onResend?: (text: string, attachments: Attached[]) => void;
  /** Put an answer into another input; shown as a button under each answer, with this label */
  onQuote?: { label: string; run: (text: string) => void };
  /** Send an answer to another session as an instruction; shown next to the quote button */
  onSendBack?: { label: string; run: (text: string) => void };
  /** A narrow column (the side chat): no centred reading width, tighter padding */
  compact?: boolean;
  /** The agent's slash commands: a message that starts with one shows it in blue, as the composer does */
  commands?: SlashCommand[];
  /** The session's folder: relative image paths in answers start here */
  base?: string;
  /** When set, ⌘F for this session shows the find bar and scrolls to its match. The side chat leaves it unset */
  sessionId?: string;
  /** Session for the live timing row when find is unavailable */
  liveSessionId?: string;
  /** The main agent's message has ended and nothing has come since (see SessionView.quiet) */
  quiet?: boolean;
}) {
  const tr = useT();
  const items = useMemo(() => (startingPrompt ? [...savedItems, startingPrompt] : savedItems), [savedItems, startingPrompt]);
  // The user message being edited (index in items)
  const [editing, setEditing] = useState<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useEffect(() => setRoot(scroller.current), []);
  // Follow new output only while the view is at the end. Any move up by the reader stops it at once (before the next
  // output can pull the view back); reaching the end again starts it
  const atBottom = useRef(true);
  const lastTop = useRef(0);
  const reduced = useReducedMotion();
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  const followFrame = useRef(0);
  const stick = useRef<Stick>({
    pinned: () => atBottom.current,
    // Glides to the end, so a new line slides in instead of the text jumping by a line. The pace is set by time, not
    // frames (a 120 Hz display would otherwise move twice as fast): each moment covers the same share of what is left,
    // about two thirds every FOLLOW_MS. A long way (opening a session, a large block arriving) is covered at once
    follow: () => {
      const el = scroller.current;
      if (!el || followFrame.current) return;
      let last = performance.now();
      const step = (now: number) => {
        followFrame.current = 0;
        if (!atBottom.current) return;
        const left = el.scrollHeight - el.clientHeight - el.scrollTop;
        if (left <= 0.5) return;
        const share = 1 - Math.exp(-Math.max(0, now - last) / FOLLOW_MS);
        last = now;
        el.scrollTop += reducedRef.current || left > el.clientHeight / 2 ? left : Math.min(left, Math.max(1, left * share));
        followFrame.current = requestAnimationFrame(step);
      };
      followFrame.current = requestAnimationFrame(step);
    },
  }).current;
  useEffect(
    () => () => {
      cancelAnimationFrame(followFrame.current);
      followFrame.current = 0;
    },
    [],
  );
  const lazy = useLazyApi(root, stick);
  const openTurnChanges = useMemo(
    () => (sessionId ? (changes: TurnChanges) => useStore.getState().openTurnDiff(sessionId, changes.before, changes.after) : null),
    [sessionId],
  );
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  // Output arrived while scrolled up (shown as a dot on the button)
  const [unseen, setUnseen] = useState(false);
  const leave = () => {
    atBottom.current = false;
    cancelAnimationFrame(followFrame.current);
    followFrame.current = 0;
    setAwayFromBottom(true);
  };
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const left = el.scrollHeight - el.scrollTop - el.clientHeight;
    // Following only ever moves down, so a move up during the reader's own input is theirs (a scrollbar drag or a
    // touch). A move up with no input is the layout's (content above changing height) and keeps following
    if (left <= 2) atBottom.current = true;
    else if (el.scrollTop < lastTop.current - 1 && (pointerDown.current || performance.now() - lastInput.current < 400)) atBottom.current = false;
    lastTop.current = el.scrollTop;
    setAwayFromBottom(!atBottom.current && left >= NEAR_END);
    if (atBottom.current) setUnseen(false);
  };
  // A wheel or key moving up is known before the scroll happens
  const lastInput = useRef(-Infinity);
  const pointerDown = useRef(false);
  const onWheel = (e: React.WheelEvent) => {
    lastInput.current = performance.now();
    if (e.deltaY < 0) leave();
  };
  const onPointerDown = () => {
    pointerDown.current = true;
    lastInput.current = performance.now();
    const up = () => {
      pointerDown.current = false;
      lastInput.current = performance.now();
    };
    window.addEventListener("pointerup", up, { once: true });
    window.addEventListener("pointercancel", up, { once: true });
  };
  const onTouchMove = () => {
    lastInput.current = performance.now();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    lastInput.current = performance.now();
    if (e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home" || (e.key === " " && e.shiftKey)) leave();
  };
  const find = useStore((s) => (sessionId && s.find?.sessionId === sessionId ? s.find : null));
  const permissionTool = useStore((s) =>
    sessionId ? (s.sessions[sessionId]?.permissions[0]?.toolCall.toolCallId ?? s.subagents[sessionId]?.permissions[0]?.toolCall.toolCallId) : undefined,
  );
  const setFindQuery = useStore((s) => s.setFindQuery);
  const stepFind = useStore((s) => s.stepFind);
  const closeFind = useStore((s) => s.closeFind);
  const query = find?.query ?? "";
  const matches = useMemo(() => (query ? findMatches(items, query) : []), [items, query]);
  const activeIndex = find && matches.length ? Math.min(find.active, matches.length - 1) : 0;
  const current = matches[activeIndex];
  const findInput = useRef<HTMLInputElement>(null);
  // Focus the field when the bar opens, not again on each step
  useEffect(() => {
    if (find) findInput.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [find?.sessionId]);
  const currentRef = useRef(current);
  currentRef.current = current;
  // Once per find step. A hit can also turn up later, when history still loading arrives: scroll to it then
  const scrolledFor = useRef<number | null>(null);
  const hasCurrent = !!current;
  useEffect(() => {
    const m = currentRef.current;
    if (!m || find?.token == null || scrolledFor.current === find.token) return;
    scrolledFor.current = find.token;
    const root = scroller.current;
    const item = root?.querySelector<HTMLElement>(`[data-find-item="${m.itemIndex}"]`);
    const hit = item?.querySelector<HTMLElement>(`[data-find-hit="${m.occurrence}"]`);
    leave();
    (hit ?? item)?.scrollIntoView({ block: "center" });
  }, [find?.token, hasCurrent]);

  // Follow new output (a new item, or the last one growing while it streams). Not while a find result is being shown
  const last = items[items.length - 1];
  const lastConversationIndex = lastConversationItemIndex(items);
  const lastConversationItem = items[lastConversationIndex];
  const finding = !!find && find.query.trim().length >= MIN_QUERY;
  useEffect(() => {
    if (finding) return;
    if (atBottom.current) stick.follow();
    else setUnseen(true);
  }, [items.length, last, lastConversationItem, finding, busy, streaming, startup, stick]);
  useLayoutEffect(() => {
    if (!root || finding || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) root.scrollTop = root.scrollHeight;
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [root, finding]);

  // The run of the button now going to the end; started again, or stopped by the reader scrolling
  const jumping = useRef<(() => void) | null>(null);
  useEffect(() => () => jumping.current?.(), []);
  const jumpToBottom = () => {
    const el = scroller.current;
    if (!el) return;
    jumping.current?.();
    // The end moves while turns on the way are drawn (a placeholder becomes the real turn), so a scroll aimed at one
    // fixed place stops short. This reads where the end is on every frame and closes in on it, and keeps following for a
    // moment after arriving, until the height is steady
    const until = performance.now() + 4000;
    let steady = 0;
    let frame = 0;
    const stop = () => {
      cancelAnimationFrame(frame);
      for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) el.removeEventListener(type, stop);
      jumping.current = null;
    };
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) el.addEventListener(type, stop, { once: true, passive: true });
    jumping.current = stop;
    const step = () => {
      const left = el.scrollHeight - el.clientHeight - el.scrollTop;
      if (left > 1) {
        steady = 0;
        el.scrollTop += reduced || performance.now() > until - 500 ? left : Math.min(left, Math.max(left * 0.2, 16));
      } else steady += 1;
      if (steady < 8 && performance.now() < until) frame = requestAnimationFrame(step);
      else stop();
    };
    frame = requestAnimationFrame(step);
  };

  const blocks = useMemo(() => groupTools(items), [items]);
  // Segments are cut at each user message; what stays the same keeps its identity, so Segment can skip it
  const segments = useMemo(() => {
    const out: Block[][] = [];
    for (const block of blocks) {
      if (block.kind === "user" || block.kind === "session_received" || out.length === 0) out.push([block]);
      else out[out.length - 1].push(block);
    }
    return out;
  }, [blocks]);
  // Where the day changes: each turn's start is its message's send time, or else its end less the time taken
  const dividers = useMemo(() => {
    let previousDay: number | null = null;
    return segments.map((segment) => {
      const first = segment[0];
      const stats = segment.find((b): b is Extract<Block, { kind: "stats" }> => b.kind === "stats");
      const start =
        (first.kind === "user" || first.kind === "session_received" ? first.at : null) ??
        (stats?.endedAt != null ? stats.endedAt - (stats.stats?.elapsed_ms ?? 0) : null);
      if (start == null) return null;
      const day = dayOf(start);
      const show = day !== previousDay;
      previousDay = day;
      return show ? start : null;
    });
  }, [segments]);
  const work = startup ? (startup === "reopening" ? "status.reopening" : "status.starting") : streaming ? workingLabel(items, quiet) : null;
  // The callbacks come from the parent as new closures on every render; the segments see steady ones
  const handlers = useRef({ onResend, onQuote, onSendBack });
  handlers.current = { onResend, onQuote, onSendBack };
  const hasResend = !!onResend;
  const quoteLabel = onQuote?.label;
  const sendBackLabel = onSendBack?.label;
  const resend = useMemo(
    () => (hasResend ? (text: string, attachments: Attached[]) => handlers.current.onResend?.(text, attachments) : undefined),
    [hasResend],
  );
  const quote = useMemo(
    () => (quoteLabel !== undefined ? { label: quoteLabel, run: (text: string) => handlers.current.onQuote?.run(text) } : undefined),
    [quoteLabel],
  );
  const sendBack = useMemo(
    () => (sendBackLabel !== undefined ? { label: sendBackLabel, run: (text: string) => handlers.current.onSendBack?.run(text) } : undefined),
    [sendBackLabel],
  );

  return (
    <div data-transcript className="relative flex min-h-0 grow flex-col">
      {find && (
        <div className="flex h-9 shrink-0 items-center gap-1.5 border-b px-3">
          <input
            ref={findInput}
            {...PLAIN_TEXT}
            aria-label={tr("transcript.findPlaceholder")}
            placeholder={tr("transcript.findPlaceholder")}
            value={find.query}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                closeFind();
              } else if (e.key === "Enter" && !isImeKey(e)) {
                e.preventDefault();
                stepFind(e.shiftKey ? -1 : 1, matches.length);
              }
            }}
            className="min-w-0 grow bg-transparent outline-none placeholder:text-muted-foreground"
          />
          <span className="font-mono text-xs text-muted-foreground tabular" aria-live="polite">
            {find.query.trim().length < MIN_QUERY ? "" : matches.length === 0 ? tr("transcript.findNone") : `${activeIndex + 1} / ${matches.length}`}
          </span>
          <button
            type="button"
            aria-label={tr("transcript.findPrevious")}
            disabled={matches.length === 0}
            onClick={() => stepFind(-1, matches.length)}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <ChevronUp className="size-3.5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label={tr("transcript.findNext")}
            disabled={matches.length === 0}
            onClick={() => stepFind(1, matches.length)}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <ChevronDown className="size-3.5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label={tr("search.close")}
            onClick={() => closeFind()}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      )}
      {/* In a wide pane the conversation keeps a readable width (52rem) in the middle; the padding grows instead, so the
        scrollbar stays at the pane's edge */}
      <div
        ref={scroller}
        data-transcript-scroll
        onScroll={onScroll}
        onWheel={onWheel}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onTouchMove={onTouchMove}
        className={cn(
          "flex min-h-0 grow flex-col gap-3 overflow-y-auto pt-4 pb-2 [overflow-anchor:none]",
          compact ? "px-3" : "px-[max(1.25rem,calc((100%_-_52rem)/2))]",
        )}
      >
        {items.length === 0 && !startup && <p className="m-auto text-xs text-muted-foreground">{tr("transcript.empty")}</p>}
        <TurnChangesContext.Provider value={openTurnChanges}>
          <LazyContext.Provider value={lazy}>
            {segments.map((segment, s) => {
              const isLast = s === segments.length - 1;
              const first = segment[0].itemIndex;
              const last = segment[segment.length - 1];
              const lastIndex =
                last.kind === "tools"
                  ? Math.max(last.tools[last.tools.length - 1].itemIndex, last.tasks[last.tasks.length - 1]?.itemIndex ?? 0)
                  : last.itemIndex;
              const inside = (index: number | null | undefined) => (index != null && index >= first && index <= lastIndex ? index : null);
              return (
                <Segment
                  key={first}
                  dividerAt={dividers[s]}
                  blocks={segment}
                  isLast={isLast}
                  eager={s >= segments.length - 3}
                  pinned={inside(editing) != null || inside(current?.itemIndex) != null}
                  live={isLast && (busy || streaming)}
                  streaming={isLast && streaming}
                  busy={busy}
                  lastItem={isLast ? lastConversationIndex : -1}
                  editing={inside(editing)}
                  setEditing={setEditing}
                  finding={finding}
                  query={finding ? find.query : ""}
                  currentItem={inside(current?.itemIndex)}
                  currentOccurrence={inside(current?.itemIndex) != null ? current!.occurrence : null}
                  permissionTool={typeof permissionTool === "string" ? permissionTool : undefined}
                  commands={commands}
                  base={base}
                  sessionId={sessionId}
                  onResend={resend}
                  onQuote={quote}
                  onSendBack={sendBack}
                />
              );
            })}
          </LazyContext.Provider>
        </TurnChangesContext.Provider>
        {work && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Working label={tr(work)} resting={work === "message.waitingSubagents"} />
            {/* Resting: the main agent is not generating, so its speed and time would only describe the subagents */}
            {!startup && work !== "message.waitingSubagents" && info && liveSessionId && (
              <LiveTurnStats sessionId={liveSessionId} writing={work === "message.writing"} />
            )}
          </div>
        )}

        {info?.cost && <span className="sr-only">{tr("transcript.sessionCost", { cost: money(info.cost.amount, info.cost.currency) })}</span>}
      </div>
      {/* Shown only while scrolled up; a dot means new output arrived below */}

      {awayFromBottom && (
        <div
          key="to-bottom"

          data-transcript-jump
          className="absolute bottom-3 left-1/2 -ml-4"
        >
          <ToBottomButton
            unseen={unseen}
            label={unseen ? `${tr("transcript.scrollToBottom")}. ${tr("transcript.newBelow")}` : tr("transcript.scrollToBottom")}
            title={tr("transcript.scrollToBottom")}
            onClick={jumpToBottom}
          />
        </div>
      )}
    </div>
  );
}
