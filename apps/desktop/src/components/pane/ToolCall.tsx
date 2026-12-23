// A tool call in the transcript. Click the row to reveal the command and its result (progressive disclosure)
import {
  Activity,
  Check,
  ChevronRight,
  CircleX,
  Clock,
  CornerUpLeft,
  FileText,
  Globe,
  MessageCircleQuestionMark,
  Pencil,
  Radio,
  Search,
  SkipForward,
  SquareTerminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";

import { useT } from "@/i18n";
import { seconds } from "@/lib/format";

import { lineDiff } from "@/lib/lineDiff";
import { summarizeTools, type ToolSummary } from "@/state/toolSummary";
import { cn } from "@/lib/utils";
import { subagentPaneOf, useStore } from "@/state/store";
import {
  isBackgroundTaskOutcome,
  type BackgroundTaskResult,
  type DiffPreview,
  type QuestionCallItem,
  type QuestionStatus,
  type SubagentCallItem,
  type SubagentEventItem,
  type SubagentHandbackItem,
  type ToolCall,
} from "@/state/transcript";
import { Marked } from "./Marked";
import { Unified } from "../PatchLines";
import { Spinner, taskOutcomePresentation } from "../icons";
import { fetchedUrl, isWebSearch, parseSearchHits, type SearchHit } from "@/lib/web";
import { Markdown, openLink } from "./Markdown";
import { isSubagentActive } from "./subagentStatus";
import { ChildCard } from "./ChildCard";
import { useNow } from "./useNow";

export const TOOL_ICONS: Record<string, typeof FileText> = {
  read: FileText,
  search: Search,
  edit: Pencil,
  execute: SquareTerminal,
  fetch: Globe,
};

const TOOL_FRAME = "overflow-hidden rounded-[10px] border bg-card";

/** A web search's hits as links (title and site); they open in the browser */
function SearchHits({ hits }: { hits: SearchHit[] }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
      {hits.map((h) => (
        <li key={h.url}>
          <a
            href={h.url}
            title={h.url}
            onClick={(e) => {
              e.preventDefault();
              openLink(h.url);
            }}
            className="flex min-w-0 items-baseline gap-2 rounded-md px-1.5 py-1 hover:bg-accent"
          >
            <span className="min-w-0 truncate text-sm">{h.title}</span>
            <span className="shrink-0 font-mono text-xs text-muted-foreground">{h.host}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

/** Result lines shown at first. Click for the rest (no scrolling while collapsed) */
const FIRST_LINES = 12;

const shortPath = (p: string) => p.split("/").slice(-3).join("/");

function Status({ t }: { t: ToolCall }) {
  const tr = useT();
  const running = t.status === "pending" || t.status === "in_progress";
  const now = useNow(running && t.startedAt != null, t.startedAt);
  // Count elapsed time while running; show the duration once done
  const elapsed = t.startedAt != null ? (running ? now : (t.endedAt ?? t.startedAt)) - t.startedAt : null;
  const time = elapsed != null && (running || elapsed >= 100) ? <span className="font-mono tabular">{seconds(Math.max(0, elapsed))}</span> : null;
  if (running)
    return (
      <span className="flex items-center gap-1 text-xs text-working">
        <Spinner className="size-3.5" aria-hidden />
        {tr("transcript.toolRunning")}
        {time}
      </span>
    );
  if (t.status === "failed" || (t.exitCode != null && t.exitCode !== 0))
    return (
      <span className="flex items-center gap-1 font-mono text-xs text-error tabular">
        <CircleX className="size-3.5" aria-hidden />
        {t.exitCode != null && t.exitCode !== 0 ? (
          <>
            <span className="font-sans">{tr("transcript.exitCode")}</span>
            {t.exitCode}
          </>
        ) : (
          <span className="font-sans">{tr("transcript.toolFailed")}</span>
        )}
      </span>
    );
  return (
    <span className="flex items-center gap-1 text-xs text-muted-foreground">
      <Check className="size-3.5" aria-hidden />
      {tr("transcript.toolDone")}
      {time}
    </span>
  );
}

/** Show only the first lines of long text; click for the rest */
function useClamp(text: string, first: number) {
  const t = useT();
  const [all, setAll] = useState(false);
  const { trimmed, head, hidden } = useMemo(() => {
    const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
    let lines = 1;
    let cut = -1;
    let pos = -1;
    while ((pos = trimmed.indexOf("\n", pos + 1)) !== -1) {
      if (lines === first) cut = pos;
      lines++;
    }
    return { trimmed, head: cut === -1 ? trimmed : trimmed.slice(0, cut), hidden: Math.max(0, lines - first) };
  }, [text, first]);
  const rest = all ? 0 : hidden;
  // The count is rendered in a monospace element, so split the translated text around {n}
  const [before, after = ""] = t("transcript.showMore", { count: rest }).split("{n}");
  const more = rest > 0 && (
    <button
      type="button"
      onClick={() => setAll(true)}
      className="flex h-7 w-full items-center px-3 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      {before}
      <span className="mx-1 font-mono tabular">{rest}</span>
      {after}
    </button>
  );
  return { text: rest ? head : trimmed, more, folded: rest > 0 };
}

/** Result text */
function Output({ text }: { text: string }) {
  const c = useClamp(text, FIRST_LINES);
  return (
    <div className="overflow-hidden rounded-md bg-background">
      {/* While collapsed, only the first lines (no scrolling). Once fully shown, cap the height and scroll */}
      <pre
        className={cn(
          "m-0 px-3 py-2 font-mono text-xs leading-5 whitespace-pre text-foreground/85 select-text",
          c.folded ? "overflow-x-auto overflow-y-hidden" : "max-h-80 overflow-auto",
        )}
      >
        {c.text}
      </pre>
      {c.more}
    </div>
  );
}

/** The executed command (long ones such as heredocs are collapsed). A find match shows the whole command, marks included */
function Command({ text, query, active }: { text: string; query?: string; active?: number | null }) {
  const c = useClamp(text, 12);
  const marked = !!query && active != null;
  return (
    <div>
      <pre className="m-0 font-mono text-xs leading-5 break-all whitespace-pre-wrap select-text">
        <span className="text-muted-foreground select-none">$ </span>
        {marked ? <Marked text={text} query={query} active={active ?? null} /> : c.text}
      </pre>
      {!marked && c.more && <div className="-mx-3">{c.more}</div>}
    </div>
  );
}

function Detail({ t, query, active }: { t: ToolCall; query?: string; active?: number | null }) {
  const tr = useT();
  const output = t.stream || t.result;
  const web = t.toolKind === "fetch" || t.toolKind === "search";
  const hits = web && output ? parseSearchHits(output) : null;
  const page = t.toolKind === "fetch" ? fetchedUrl(t.title) : null;
  if (hits || page) {
    return (
      <div className="flex flex-col gap-2 px-3 pt-0.5 pb-3">
        {page && (
          <a
            href={page}
            title={page}
            onClick={(e) => {
              e.preventDefault();
              openLink(page);
            }}
            className="w-fit font-mono text-xs break-all text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            {page}
          </a>
        )}
        {hits ? (
          <SearchHits hits={hits} />
        ) : output ? (
          // What the agent took from the page
          <div className="rounded-md bg-background px-3 py-2 text-sm">
            <Markdown text={output} />
          </div>
        ) : null}
      </div>
    );
  }
  // File contents read or written are clear from the diff or title, so show only the path
  // Short commands fully readable in the title are not shown again
  const showCommand = !!t.command && (!!t.note || t.command !== t.title || t.command.length > 60);
  const showPath = t.path && t.toolKind !== "execute" && !t.title.includes(shortPath(t.path));
  return (
    <div className="flex flex-col gap-2 px-3 pt-0.5 pb-3">
      {showCommand && <Command text={t.command!} query={query} active={active} />}
      {showPath && <p className="m-0 font-mono text-xs break-all text-muted-foreground select-text">{t.path}</p>}
      {output ? (
        <Output text={output} />
      ) : (
        !showCommand && !showPath && !t.note && <p className="m-0 text-xs text-muted-foreground">{tr("transcript.noResult")}</p>
      )}
    </div>
  );
}

const ToolRow = memo(function ToolRow({ t, itemIndex, query, active }: { t: ToolCall; itemIndex: number; query?: string; active: number | null }) {
  const tr = useT();
  const [expanded, setOpen] = useState(false);
  // The match may be in the command under the row, which is closed until then
  const current = active != null;
  const open = expanded || current;
  useEffect(() => {
    if (current) setOpen(true);
  }, [current]);
  // Agents report web searches with the fetch kind too: tell them apart by the title
  const Icon = isWebSearch(t.title, t.toolKind) ? Search : (TOOL_ICONS[t.toolKind] ?? Wrench);
  const hasDetail = !!(t.command || t.path || t.note || t.stream || t.result);
  // What the agent said it was doing reads better than the command itself; the command stays in the detail
  const title = t.note || t.title || t.command || tr("transcript.tool");
  // A short command is the title itself (it is not repeated below); longer ones are marked in the detail
  const showCommand = !!t.command && (t.command !== t.title || t.command.length > 60);
  const markTitle = !!query && !!t.command && !showCommand;
  return (
    <div data-find-item={itemIndex}>
      <ToolDisclosure
        icon={Icon}
        title={title}
        titleClassName={t.note ? "text-xs" : undefined}
        markedTitle={markTitle ? <Marked text={title} query={query} active={active} /> : undefined}
        status={<Status t={t} />}
        open={open}
        onToggle={hasDetail ? () => setOpen(!open) : undefined}
      >
        <Detail t={t} query={query} active={active} />
      </ToolDisclosure>
    </div>
  );
});

function ToolDisclosure({
  icon: Icon,
  title,
  markedTitle,
  titleClassName = "font-mono text-xs",
  status,
  open,
  onToggle,
  children,
}: {
  icon: LucideIcon;
  title: string;
  markedTitle?: React.ReactNode;
  titleClassName?: string;
  status: React.ReactNode;
  open: boolean;
  onToggle?: () => void;
  children: React.ReactNode;
}) {
  return (
    <>
      <button
        type="button"
        aria-expanded={onToggle ? open : undefined}
        disabled={!onToggle}
        onClick={onToggle}
        className={cn("flex h-9 w-full items-center gap-3 px-3 text-left", onToggle && "hover:bg-accent/50")}
      >
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className={cn("min-w-0 grow truncate", titleClassName)} title={title}>
          {markedTitle ?? title}
        </span>
        <span className="flex shrink-0">{status}</span>
        {onToggle && (
          <span style={{ rotate: `${open ? 90 : 0}deg` }} className="flex text-muted-foreground">
            <ChevronRight className="size-3.5" aria-hidden />
          </span>
        )}
      </button>

      {open && (
        <div
          key="detail"

          className="overflow-hidden"
        >
          {children}
        </div>
      )}
    </>
  );
}

export function BackgroundTaskCall({ result }: { result: BackgroundTaskResult }) {
  return (
    <div className={TOOL_FRAME}>
      <BackgroundTaskRow result={result} />
    </div>
  );
}

function BackgroundTaskRow({ result }: { result: BackgroundTaskResult }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { label, color, Icon } = taskOutcomePresentation(result.taskType, result.state);
  const status = result.state === "completed" ? "transcript.toolDone" : result.state === "failed" ? "transcript.toolFailed" : "pane.shellStopped";
  return (
    <>
      <ToolDisclosure
        icon={result.taskType === "monitor" ? Activity : result.taskType === "shell" ? SquareTerminal : Wrench}
        title={result.description}
        status={
          <span title={t(label)} className={cn("flex items-center gap-1 text-xs", color)}>
            <Icon className="size-3.5" aria-hidden />
            {t(status)}
          </span>
        }
        open={open}
        onToggle={() => setOpen((expanded) => !expanded)}
      >
        <div className="flex flex-col gap-2 border-t px-3 py-2">
          <p className="m-0 text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text">{result.description}</p>
          {result.summary && <Output text={result.summary} />}
        </div>
      </ToolDisclosure>
    </>
  );
}

function QuestionStatusBadge({ status }: { status: QuestionStatus }) {
  const t = useT();
  switch (status) {
    case "pending":
      return (
        <span className="flex items-center gap-1 text-xs text-permission">
          <Spinner className="size-3.5" aria-hidden />
          {t("transcript.questionPending")}
        </span>
      );
    case "answered":
      return (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <Check className="size-3.5" aria-hidden />
          {t("transcript.questionAnswered")}
        </span>
      );
    case "declined":
      return (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <SkipForward className="size-3.5" aria-hidden />
          {t("transcript.questionSkipped")}
        </span>
      );
    case "withdrawn":
      return (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <CircleX className="size-3.5" aria-hidden />
          {t("transcript.questionWithdrawn")}
        </span>
      );
    case "cancelled":
      return (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <CircleX className="size-3.5" aria-hidden />
          {t("transcript.questionCancelled")}
        </span>
      );
  }
}

export const QuestionCall = memo(function QuestionCall({
  item,
  itemIndex,
  query,
  active,
}: {
  item: QuestionCallItem;
  itemIndex: number;
  query?: string;
  active: number | null;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const current = active != null;
  const open = expanded || current;
  useEffect(() => {
    if (current) setExpanded(true);
  }, [current]);

  const rawTitle = item.question || item.entries[0]?.label || t("permission.question");
  const title = rawTitle.split("\n")[0].trim() || t("permission.question");
  const singleChoice = item.entries.length === 1 && item.entries[0].key === "choice";
  const singleIdenticalEntry = !singleChoice && item.entries.length === 1 && item.question && item.entries[0].label === item.question;
  // The header already shows a one-line question
  const showPrompt = !!item.question && !singleIdenticalEntry && item.question.trim() !== title;
  const answerOf = (entry: QuestionCallItem["entries"][number]) =>
    entry.booleanAnswer !== undefined ? t(entry.booleanAnswer ? "permission.questionYes" : "permission.questionNo") : entry.answer || undefined;
  const anyAnswer = item.entries.some((entry) => answerOf(entry) !== undefined);
  // Once answered, show what was answered: fields left empty (an optional "Other" note) and the agent's echo of the
  // questions add nothing
  const entries = item.status !== "pending" && anyAnswer ? item.entries.filter((entry) => answerOf(entry) !== undefined) : item.entries;
  const markHeader = !!query && !!item.question && !open;

  return (
    <div data-find-item={itemIndex} className={TOOL_FRAME}>
      <ToolDisclosure
        icon={MessageCircleQuestionMark}
        title={title}
        markedTitle={markHeader ? <Marked text={title} query={query} active={active} /> : undefined}
        titleClassName="text-xs"
        status={<QuestionStatusBadge status={item.status} />}
        open={open}
        onToggle={() => setExpanded((v) => !v)}
      >
        <div className="flex flex-col gap-2.5 border-t px-3 py-2.5">
          {showPrompt && (
            <p className="m-0 text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground/90 select-text">
              {query ? <Marked text={item.question} query={query} active={active} /> : item.question}
            </p>
          )}
          {singleChoice ? (
            (() => {
              const entry = item.entries[0];
              if (entry.answer) {
                return (
                  <div className="flex items-start gap-2 rounded-md bg-background px-2.5 py-1.5 text-xs select-text">
                    <Check className="mt-0.5 size-3.5 shrink-0 text-working" aria-hidden />
                    <span className="min-w-0 whitespace-pre-wrap wrap-anywhere text-foreground">{entry.answer}</span>
                  </div>
                );
              }
              if (entry.options?.length) {
                return (
                  <ul className="m-0 flex list-none flex-col gap-1 p-0">
                    {entry.options.map((opt, idx) => (
                      <li
                        key={idx}
                        className="rounded-md bg-background/60 px-2.5 py-1 text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text"
                      >
                        {opt}
                      </li>
                    ))}
                  </ul>
                );
              }
              return null;
            })()
          ) : entries.length > 0 ? (
            <div className="flex flex-col gap-2">
              {entries.map((entry, idx) => {
                const answerText = answerOf(entry);
                const markLabel = singleIdenticalEntry && idx === 0 && !!query;
                return (
                  <div key={entry.key} className="flex flex-col gap-1">
                    <div className="text-xs leading-relaxed font-medium whitespace-pre-wrap wrap-anywhere text-foreground/90 select-text">
                      {markLabel ? <Marked text={entry.label} query={query} active={active} /> : entry.label}
                    </div>
                    {entry.description && (
                      <p className="m-0 text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text">{entry.description}</p>
                    )}
                    {answerText !== undefined ? (
                      <div className="flex items-start gap-2 rounded-md bg-background px-2.5 py-1.5 text-xs select-text">
                        <Check className="mt-0.5 size-3.5 shrink-0 text-working" aria-hidden />
                        <span className="min-w-0 whitespace-pre-wrap wrap-anywhere text-foreground">{answerText}</span>
                      </div>
                    ) : entry.options?.length && item.status === "pending" ? (
                      <ul className="m-0 flex list-none flex-col gap-1 p-0">
                        {entry.options.map((opt, optIdx) => (
                          <li
                            key={optIdx}
                            className="rounded-md bg-background/60 px-2.5 py-1 text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text"
                          >
                            {opt}
                          </li>
                        ))}
                      </ul>
                    ) : item.status === "answered" && !item.rawResult ? (
                      <p className="m-0 text-xs text-muted-foreground">{t("transcript.questionNoAnswer")}</p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
          {item.rawResult && !anyAnswer && <Output text={item.rawResult} />}
        </div>
      </ToolDisclosure>
    </div>
  );
});

/** A child subagent launched by this session. Click to open its read-only transcript pane (Peek). */
export const SubagentCall = memo(function SubagentCall({
  item,
  itemIndex,
  sessionId,
  query,
  active,
}: {
  item: SubagentCallItem;
  itemIndex: number;
  sessionId?: string;
  query?: string;
  active: number | null;
}) {
  const t = useT();
  // Only what the card shows: the subagent's transcript changes on every streamed chunk
  const paneId = sessionId ? subagentPaneOf(sessionId, item.subagentId) : null;
  const liveInfo = useStore((s) => (paneId ? s.subagents[paneId]?.info : undefined));
  const hasPermission = useStore((s) => (paneId ? (s.subagents[paneId]?.permissions.length ?? 0) > 0 : false));
  const pendingTask = useStore((s) =>
    paneId ? s.subagents[paneId]?.transcript.backgroundTasks.find((task) => !isBackgroundTaskOutcome(task.state)) : undefined,
  );
  const title = liveInfo?.title || item.title || t("subagent.defaultTitle");
  const description = liveInfo?.description ?? item.description;
  const state = liveInfo?.state ?? item.state;
  const stopReason = liveInfo?.stop_reason ?? item.stopReason;
  const canCancel = liveInfo?.can_cancel ?? item.canCancel;
  const handedBack = liveInfo?.handed_back || item.handedBack || false;
  const running = isSubagentActive(state);
  const now = useNow(running && item.startedAt != null, item.startedAt);
  const elapsed = item.startedAt != null ? (running ? now : (item.endedAt ?? item.startedAt)) - item.startedAt : null;
  const time = elapsed != null && (running || elapsed >= 100) ? seconds(Math.max(0, elapsed)) : null;
  const model = liveInfo?.model;
  const waitingTask = state === "waiting" ? pendingTask : undefined;
  const waitingLine = waitingTask ? t("subagent.waitingDetail", { task: waitingTask.description || waitingTask.name || waitingTask.id }) : null;
  const subtitle = waitingLine ?? (description && description !== title ? description : null);
  const canOpen = !!sessionId;
  // A subagent runs as its parent's agent: the chip shows that agent's logo with the model
  const parentAgent = useStore((s) => (sessionId ? s.records[sessionId]?.agent : undefined));
  const stopLabel = t("subagent.stopLabel", { title });

  return (
    <ChildCard
      itemIndex={itemIndex}
      title={title}
      titleNode={query ? <Marked text={title} query={query} active={active} /> : undefined}
      chip={{ agent: parentAgent, text: model ?? null }}
      subtitle={subtitle}
      subtitleNode={query && !waitingLine && subtitle ? <Marked text={subtitle} query={query} active={active} /> : undefined}
      subtitleActive={!!waitingLine}
      state={{ state, stopReason, hasPermission, handedBack }}
      time={time}
      openLabel={t("subagent.openPane", { title })}
      onOpen={canOpen ? () => sessionId && useStore.getState().openSubagent(sessionId, item.subagentId) : undefined}
      stopLabel={stopLabel}
      onStop={canOpen && canCancel && running ? () => void useStore.getState().cancelSubagent(sessionId, item.subagentId) : undefined}
    />
  );
});

/** Dedicated card for a subagent handing back its final report to the parent/main session. */
export const SubagentHandbackCall = memo(function SubagentHandbackCall({
  item,
  itemIndex,
  base,
  query,
  active,
}: {
  item: SubagentHandbackItem;
  itemIndex: number;
  base?: string;
  query?: string;
  active: number | null;
}) {
  const t = useT();
  // A handback still being sent starts open; a finished one starts folded, like finished tasks
  const [expanded, setExpanded] = useState(item.status === "sending");
  const current = active != null;
  const open = expanded || current;
  useEffect(() => {
    if (current) setExpanded(true);
  }, [current]);

  const sending = item.status === "sending";
  const now = useNow(sending && item.startedAt != null, item.startedAt);
  const elapsed = item.startedAt != null ? (sending ? now : (item.endedAt ?? item.startedAt)) - item.startedAt : null;
  const time = elapsed != null && (sending || elapsed >= 100) ? seconds(Math.max(0, elapsed)) : null;

  const statusNode =
    item.status === "sending" ? (
      <span className="flex items-center gap-1 text-xs text-working">
        <Spinner className="size-3.5" aria-hidden />
        {t("subagent.handbackSending")}
      </span>
    ) : item.status === "failed" ? (
      <span className="flex items-center gap-1 text-xs text-error">
        <CircleX className="size-3.5" aria-hidden />
        {t("subagent.handbackFailed")}
      </span>
    ) : (
      <span className="flex items-center gap-1 text-xs text-working">
        <Check className="size-3.5" aria-hidden />
        {t("subagent.handbackDelivered")}
      </span>
    );

  return (
    <div data-find-item={itemIndex} className={TOOL_FRAME}>
      <ToolDisclosure
        icon={CornerUpLeft}
        title={t("subagent.handbackTitle")}
        titleClassName="text-xs font-medium text-foreground"
        status={
          <span className="flex items-center gap-1.5">
            {statusNode}
            {time && <span className="font-mono text-xs text-muted-foreground tabular">{time}</span>}
          </span>
        }
        open={open}
        onToggle={item.message ? () => setExpanded((v) => !v) : undefined}
      >
        {item.message && (
          <div className="border-t px-3.5 py-3">
            <Markdown text={item.message} base={base} needle={query} activeOccurrence={active} />
          </div>
        )}
      </ToolDisclosure>
    </div>
  );
});

/** Dedicated timeline indicator when a subagent yields to wait for background events or resumes when an event arrives. */
export const SubagentEventCard = memo(function SubagentEventCard({ item, liveWaiting }: { item: SubagentEventItem; liveWaiting?: boolean }) {
  const t = useT();
  if (item.event === "resumed") {
    return (
      <div className="flex flex-col gap-1 py-1 text-xs text-muted-foreground">
        <div className="flex items-center gap-2">
          <span className="h-px grow bg-border" />
          <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
            <Radio className="size-3 text-working" aria-hidden />
            {t("subagent.eventResumed")}
          </span>
          <span className="h-px grow bg-border" />
        </div>
        {item.summary && <p className="m-0 text-center font-mono text-[11px] wrap-anywhere text-muted-foreground/80 select-text">{item.summary}</p>}
      </div>
    );
  }

  return (
    <div className={cn(TOOL_FRAME, "px-3 py-2 text-xs")}>
      <div className={cn("flex items-center gap-2 font-medium", liveWaiting ? "text-working" : "text-muted-foreground")}>
        <Clock className="size-3.5 shrink-0" aria-hidden />
        <span>{t(liveWaiting ? "subagent.waitingForEvents" : "subagent.waitedForEvents")}</span>
      </div>
      {item.tasks && item.tasks.length > 0 && (
        <ul className="m-0 mt-1.5 flex list-none flex-col gap-1 p-0 pl-5 text-muted-foreground">
          {item.tasks.map((task) => {
            const TaskIcon = task.taskType === "monitor" ? Activity : task.taskType === "shell" ? SquareTerminal : Wrench;
            return (
              <li key={task.id} className="flex min-w-0 items-center gap-1.5">
                <TaskIcon className="size-3 shrink-0" aria-hidden />
                <span className="truncate select-text" title={task.label}>
                  {task.label}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});

/** The sentence-like summary of a run of calls: what was written, run and used, with the lines added */
function summaryParts(sum: ToolSummary, t: ReturnType<typeof useT>): string[] {
  const files = (list: string[]) => {
    const shown = list.slice(0, 2).join(", ");
    return list.length > 2 ? t("transcript.sumMoreFiles", { files: shown, count: list.length - 2 }) : shown;
  };
  const parts: string[] = [];
  if (sum.created.length) parts.push(t("transcript.sumCreated", { files: files(sum.created) }));
  if (sum.edited.length) parts.push(t("transcript.sumEdited", { files: files(sum.edited) }));
  if (sum.commandNotes.length > 0) {
    const shown = sum.commandNotes.slice(0, 2).join(", ");
    const rest = sum.commands - Math.min(2, sum.commandNotes.length);
    parts.push(rest > 0 ? t("transcript.sumMoreFiles", { files: shown, count: rest }) : shown);
  } else if (sum.commands) parts.push(t("transcript.sumCommands", { count: sum.commands }));
  if (sum.reads) parts.push(t("transcript.sumReads", { count: sum.reads }));
  if (sum.searches) parts.push(t("transcript.sumSearches", { count: sum.searches }));
  if (sum.fetches) parts.push(t("transcript.sumFetches", { count: sum.fetches }));
  for (const n of sum.named) parts.push(t("transcript.sumUsed", { name: n.name, count: n.count }));
  if (sum.tasksDone) parts.push(t("transcript.sumTasksDone", { count: sum.tasksDone }));
  if (sum.tasksFailed) parts.push(t("transcript.sumTasksFailed", { count: sum.tasksFailed }));
  return parts;
}

/** A turn’s tool calls in one frame. `find` marks the command the in-pane find is on (`active` is that occurrence, or null) */
export const ToolCalls = memo(function ToolCalls({
  tools,
  tasks = [],
  find,
  permissionTool,
}: {
  tools: { tool: ToolCall; itemIndex: number }[];
  tasks?: { task: BackgroundTaskResult; itemIndex: number }[];
  permissionTool?: string;
  find?: { query: string; activeItem: number | null; activeOccurrence: number | null };
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const activeItem = find?.activeItem;
  const open = expanded || (activeItem != null && tools.some((row) => row.itemIndex === activeItem));
  const awaitingPermission = permissionTool !== undefined && tools.some(({ tool }) => tool.id === permissionTool);
  let running = 0;
  let pending = 0;
  let failed = 0;
  for (const { tool } of tools) {
    if (tool.status === "failed" || (tool.exitCode != null && tool.exitCode !== 0)) failed++;
    else if (tool.status === "in_progress") running++;
    else if (tool.status === "pending") pending++;
  }
  const sum = useMemo(
    () =>
      summarizeTools(
        tools.map((row) => row.tool),
        tasks.map((row) => row.task),
      ),
    [tools, tasks],
  );
  const parts = summaryParts(sum, t);
  // Nothing recognisable yet (calls only just started): fall back to the count
  const text = parts.length > 0 ? parts.join(", ") : t("transcript.toolGroup", { count: tools.length });

  return (
    <div className={TOOL_FRAME}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setExpanded(!open)}
        title={text}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left text-xs hover:bg-accent"
      >
        <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")} aria-hidden />
        {/* Still running: the summary shimmers like the working indicator; once done it is plain gray. Keyed by the text:
            WebKit keeps a running transform animation sized for the box it started in, so when the summary grows the
            sweep would cover only part of it, every cycle; a new element starts the sweep over at the new width */}
        <span key={text} className={cn("min-w-0 truncate", running > 0 || pending > 0 ? "shimmer [--shimmer-surface:var(--card)]" : "text-muted-foreground")}>
          {text}
        </span>
        {(sum.added > 0 || sum.removed > 0) && (
          <span className="flex shrink-0 gap-1 font-mono tabular-nums">
            {sum.added > 0 && <span className="text-working">+{sum.added}</span>}
            {sum.removed > 0 && <span className="text-error">-{sum.removed}</span>}
          </span>
        )}
        {/* The state of the calls stays on the same line, at its end */}
        <span className="ml-auto flex shrink-0 items-center gap-2 tabular-nums">
          {running > 0 && <span className="text-working">{t("transcript.toolGroupRunning", { count: running })}</span>}
          {pending > 0 && <span className="text-muted-foreground">{t("transcript.toolGroupPending", { count: pending })}</span>}
          {awaitingPermission && <span className="text-foreground">{t("transcript.toolGroupPermission")}</span>}
          {failed > 0 && <span className="text-error">{t("transcript.toolGroupFailed", { count: failed })}</span>}
        </span>
      </button>
      {open && (
        <div className="border-t">
          {tools.map(({ tool, itemIndex }, index) => (
            <div key={itemIndex} className={cn(index > 0 && "border-t")}>
              <ToolRow t={tool} itemIndex={itemIndex} query={find?.query} active={activeItem === itemIndex ? (find?.activeOccurrence ?? null) : null} />
              {tool.diffs.map((diff, k) => (
                <div key={k} className="px-2 pb-2">
                  <DiffBlock d={diff} />
                </div>
              ))}
            </div>
          ))}
          {tasks.map(({ task, itemIndex }) => (
            <div key={itemIndex} className="border-t">
              <BackgroundTaskRow result={task} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

/** A file diff in the transcript. Click the header to collapse */
const DiffBlock = memo(function DiffBlock({ d }: { d: DiffPreview }) {
  const t = useT();
  const [open, setOpen] = useState(true);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const diff = useMemo(() => (d.omitted ? { lines: [], ...d.omitted } : lineDiff(d.oldText, d.newText)), [d.oldText, d.newText, d.omitted]);
  return (
    <figure className="m-0 overflow-hidden rounded-[10px] border bg-card">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-8 w-full items-center gap-2 px-3 text-left hover:bg-accent/50"
      >
        <span style={{ rotate: `${open ? 90 : 0}deg` }} className="flex text-muted-foreground">
          <ChevronRight className="size-3.5" aria-hidden />
        </span>
        <span className="min-w-0 grow truncate font-mono text-xs" title={d.path}>
          {shortPath(d.path)}
        </span>
        {(d.omitted ? d.omitted.created : d.oldText == null) && <span className="text-xs text-muted-foreground">{t("transcript.newFile")}</span>}
        <span className="font-mono text-xs tabular">
          <span className="text-working">+{diff.added}</span> <span className="text-error">−{diff.removed}</span>
        </span>
      </button>

      {open && d.omitted && <p className="m-0 border-t px-3 py-2 text-xs text-muted-foreground">{t("transcript.diffTooLarge")}</p>}
      {open && !d.omitted && (
        <div key="lines" className="overflow-hidden border-t">
          <div ref={setScrollEl} className="max-h-72 overflow-auto py-1 font-mono text-xs leading-5 select-text">
            <Unified lines={diff.lines} scrollEl={scrollEl} fallbackHeight={288} />
          </div>
        </div>
      )}
    </figure>
  );
});
