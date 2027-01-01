import { Check, Copy, CornerUpLeft, Diff, Ellipsis, Mail, Paperclip, Reply, Share, TextCursorInput } from "lucide-react";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { AgentLogo } from "@/components/agentLogo";
import { ChildCard, sessionAsChild } from "@/components/pane/ChildCard";
import { SESSION_MENTION } from "@/components/pane/chip";
import { Working, workingLabel } from "@/components/pane/messageParts";
import { useSaidSelection } from "@/components/pane/useSaidSelection";
import { QuestionCall } from "@/components/pane/QuestionCall";
import { BackgroundTaskCall, TOOL_FRAME, ToolCalls, ToolDisclosure, ToolText } from "@/components/pane/ToolCalls";
import {
  LiveElapsed,
  ContextReset,
  Notice,
  PlanCard,
  PromptBubble,
  ThoughtFold,
  ToBottomButton,
  TurnChangesContext,
  TurnStatsRow,
} from "@/components/pane/transcriptParts";
import { dayOf, SentAt, TimeDivider } from "@/components/pane/TranscriptTime";
import { isWorkflowSender, requestedWorkflow } from "@/components/pane/workflowParts";
import { StatusIcon } from "@/components/status";
import { contentLang, useT } from "@/i18n";
import type { AttachmentPreview } from "@/lib/attachments";
import { seconds, tokens } from "@/lib/format";
import { compactQuote, findQuoted, quotable, splitQuote } from "@/lib/quote";
import { cn } from "@/lib/utils";
import { recipientMentions, sessionAddress, type SessionPeer } from "@/lib/sessionAddress";
import type { EventRecord } from "@/lib/types";
import { delegatedSession, groupTools, updateSegments, type SegmentsCache } from "@/state/toolGroups";
import { historyReader, INTERRUPTED, type TranscriptItem } from "@/state/transcript";
import { Asks } from "./Asks";
import { Composer, draftKey, quoteKey } from "./Composer";
import type { Info, Log, RemoteSession, RemoteWorkflow, Waiting } from "./feed";
import { Held } from "./Held";
import { ManageRows, ManageSheet, useManages, type Managing } from "./manage";
import { Markdown, openLink } from "./Markdown";
import { MarkedText, useProfiles, type Profile } from "./mentions";
import { useComputer, useGo } from "./computers";
import { goBack } from "./nav";
import { PhotoViewer, type Shown } from "./PhotoViewer";
import { urlOf } from "./send";
import { shares, shareText } from "./share";
import { profileName } from "./status";
import { Spinner } from "@/components/icons";
import { IconButton, Sheet, SheetRow, TopBar } from "./ui";
import { Sessions, WorkflowRow, WorkflowSheet } from "./Workflows";

type Block = ReturnType<typeof groupTools>[number];
type Stats = Extract<TranscriptItem, { kind: "stats" }>;

/** Incrementally fold appended SSE log events into transcript items and tool-grouped blocks, resetting on log replacement */
export function createLogProjector() {
  let reader = historyReader();
  let processed = 0;
  let firstEvent: EventRecord | null = null;
  let lastEvent: EventRecord | null = null;
  let segCache: SegmentsCache | null = null;
  let cachedItems: TranscriptItem[] = [];
  let cachedBlocks: Block[] = [];

  return (events: EventRecord[] | undefined): { items: TranscriptItem[]; blocks: Block[] } | null => {
    if (!events) return null;
    const canAppend = processed > 0 && events.length >= processed && events[0] === firstEvent && events[processed - 1] === lastEvent;
    if (canAppend && events.length === processed) {
      return { items: cachedItems, blocks: cachedBlocks };
    }
    if (!canAppend) {
      reader = historyReader();
      processed = 0;
      segCache = null;
    }
    if (events.length > processed) {
      reader.add(events.slice(processed));
      processed = events.length;
      firstEvent = events[0] ?? null;
      lastEvent = events[events.length - 1] ?? null;
    }
    cachedItems = reader.finish().transcript.items.slice();
    segCache = updateSegments(segCache, cachedItems);
    cachedBlocks = segCache.segments.flatMap((s) => s.blocks);
    return { items: cachedItems, blocks: cachedBlocks };
  };
}

/** The last answer of each finished turn, with how the turn went; the stats shown there are not shown again */
export function turnEnds(blocks: Block[], live: boolean): { ends: Map<number, Stats | null>; attached: Set<number> } {
  const ends = new Map<number, Stats | null>();
  const attached = new Set<number>();
  let answer: number | null = null;
  blocks.forEach((b, i) => {
    if (b.kind === "agent") answer = i;
    else if (b.kind === "user" || b.kind === "session_received") {
      if (answer !== null) ends.set(answer, null);
      answer = null;
    } else if (b.kind === "stats") {
      if (answer !== null) {
        ends.set(answer, b.error ? null : b);
        if (!b.error) attached.add(i);
      }
      answer = null;
    }
  });
  if (!live && answer !== null) ends.set(answer, null);
  return { ends, attached };
}

/** Nothing to say of a turn that ran no model (a command the agent answers by itself) */
function saysSomething({ stats, error, changes, stopReason }: Stats): boolean {
  const u = stats?.usage;
  const unused = !!u && u.input + u.cached_read + u.cached_write + u.output === 0;
  return !!error || !!changes || stopReason === "cancelled" || stopReason === INTERRUPTED || !unused;
}

const PAGE = 60;
/** Earlier blocks are added when the top is this near */
const EARLIER_WITHIN = 900;
const ICON = "size-[18px] shrink-0 text-muted-foreground";
const TOOL_TEXT = { Markdown, openLink };

interface Props {
  session: RemoteSession;
  log: Log | undefined;
  info: Info | null;
  waiting: Waiting[];
  /** Workflows of this session that wait for the person */
  asking: RemoteWorkflow[];
  workflows: RemoteWorkflow[];
  operate: boolean;
}

export function Conversation(props: Props) {
  const { session, waiting, asking, workflows, operate } = props;
  const t = useT();
  const go = useGo();
  const [details, setDetails] = useState(false);
  const [managing, setManaging] = useState<Managing | null>(null);
  const gone = () => goBack({ page: "home" });
  const [flow, setFlow] = useState<string | null>(null);
  const openFlow = useCallback((id: string) => {
    setDetails(false);
    setFlow(id);
  }, []);
  const openDetails = useCallback(() => setDetails(true), []);
  return (
    <>
      <TopBar
        title={session.title}
        icon={
          <>
            <AgentLogo agent={session.agent} />
            <StatusIcon
              status={asking.length > 0 ? "awaiting_permission" : session.status}
              chat={session.chat}
              asking={waiting.some((w) => w.kind === "question")}
              className="size-3.5"
            />
          </>
        }
        detail={
          session.folder && (
            <>
              <span className="shrink-0 truncate">{session.folder}</span>
              {session.branch && <span className="min-w-0 truncate font-mono">{session.branch}</span>}
            </>
          )
        }
        parent={{ page: "home" }}
        onTitle={() => setDetails(true)}
      >
        {session.folder && <IconButton Icon={Diff} label={t("remote.changes")} onClick={() => go({ page: "changes", session: session.id })} />}
        <IconButton Icon={Ellipsis} label={t("remote.details")} onClick={() => setDetails(true)} />
      </TopBar>
      <Details
        {...props}
        open={details}
        onClose={() => setDetails(false)}
        onWorkflow={openFlow}
        onManage={(step) => {
          setDetails(false);
          setManaging({ session, step });
        }}
        onGone={gone}
      />
      <ManageSheet managing={managing} onChange={setManaging} onGone={gone} />
      <WorkflowSheet workflow={workflows.find((w) => w.id === flow) ?? null} onClose={() => setFlow(null)} operate={operate} />
      <Body {...props} onDetails={openDetails} onWorkflow={openFlow} />
    </>
  );
}

function Body(props: Props & { onDetails: () => void; onWorkflow: (id: string) => void }) {
  const { session, log, info, waiting, asking, workflows, operate, onDetails, onWorkflow } = props;
  const t = useT();
  const sessions = useContext(Sessions);
  const profiles = useProfiles();
  const go = useGo();
  const events = log?.events;
  const projector = useRef<ReturnType<typeof createLogProjector> | null>(null);
  projector.current ??= createLogProjector();
  const projected = useMemo(() => projector.current!(events), [events]);
  const items = projected?.items ?? null;
  const blocks = projected?.blocks ?? null;
  const sessionsList = useMemo(() => [...sessions.values()], [sessions]);
  /** The first block drawn, once the person has gone up from the end. Until then: the last ones */
  const [first, setFirst] = useState<number | null>(null);
  /** How far the top of the screen was from the end, before earlier blocks were added above it */
  const kept = useRef<number | null>(null);
  /** Written into the message box from outside it, which then has to read it */
  const [refills, setRefills] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  // Its first words are the sheet's title, also while the sheet leaves
  const lastPicked = useRef("");
  if (picked !== null) lastPicked.current = picked;
  const scroller = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const [quote, setQuote] = useState(() => localStorage.getItem(quoteKey(session.id)));
  const [replies, setReplies] = useState(0);
  const changeQuote = useCallback(
    (next: string | null) => {
      setQuote(next);
      if (next) localStorage.setItem(quoteKey(session.id), next);
      else localStorage.removeItem(quoteKey(session.id));
    },
    [session.id],
  );
  const onSent = useCallback(() => setFollowing(true), []);
  const reply = (text: string) => {
    changeQuote(text);
    setReplies((n) => n + 1);
  };
  const [area, setArea] = useState<HTMLDivElement | null>(null);
  const setScroller = useCallback((el: HTMLDivElement | null) => {
    scroller.current = el;
    setArea(el);
  }, []);
  const selection = useSaidSelection(area, operate);
  /** The message a quote was taken from, to scroll to once it is drawn */
  const [quoted, setQuoted] = useState<{ index: number; n: number } | null>(null);
  const [seen, setSeen] = useState(0);
  const working = session.status === "working" || session.status === "starting";
  const count = events?.length ?? 0;
  if (following && seen !== count) setSeen(count);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  }, [blocks, following, working]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && kept.current !== null) el.scrollTop = el.scrollHeight - kept.current;
    kept.current = null;
  }, [first]);
  useLayoutEffect(() => {
    const item = quoted && scroller.current?.querySelector<HTMLElement>(`[data-item="${quoted.index}"]`);
    if (!item) return;
    item.scrollIntoView({ block: item.offsetHeight > (scroller.current?.clientHeight ?? 0) ? "start" : "center" });
    item.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 600, easing: "ease-out" });
  }, [quoted]);
  // The keyboard, a question or a longer draft takes room from the conversation: its end stays in view
  useEffect(() => {
    const el = scroller.current;
    if (!el || !following) return;
    const watch = new ResizeObserver(() => (el.scrollTop = el.scrollHeight));
    watch.observe(el);
    return () => watch.disconnect();
  }, [following, blocks === null]); // eslint-disable-line react-hooks/exhaustive-deps
  const { ends, attached } = useMemo(() => turnEnds(blocks ?? [], working), [blocks, working]);
  const days = useMemo(() => {
    const at = new Map<number, number>();
    let day = 0;
    blocks?.forEach((b, i) => {
      if (b.kind !== "user" || !b.at || dayOf(b.at) === day) return;
      day = dayOf(b.at);
      at.set(i, b.at);
    });
    return at;
  }, [blocks]);
  const openChanges = useMemo(() => (session.folder ? () => go({ page: "changes", session: session.id }) : null), [session.folder, session.id, go]);

  if (!blocks || !items)
    return (
      <div role="status" className="flex grow items-center justify-center gap-2 px-4 py-10 text-muted-foreground">
        <Spinner className="size-4" aria-hidden />
        {t("transcript.reading")}
      </div>
    );
  const start = Math.min(first ?? Infinity, Math.max(0, blocks.length - PAGE));
  const earlier = () => {
    const el = scroller.current;
    if (!el || kept.current !== null || start === 0) return;
    kept.current = el.scrollHeight - el.scrollTop;
    setFirst(Math.max(0, start - PAGE));
  };
  const toQuoted = (text: string, before: number) => {
    const index = findQuoted(items, text, before);
    if (index === null) return false;
    const at = blocks.findIndex((b) => b.itemIndex === index);
    setFollowing(false);
    setFirst(Math.min(start, Math.max(0, at - 5)));
    setQuoted((cur) => ({ index, n: (cur?.n ?? 0) + 1 }));
    return true;
  };
  /** Back into the message box, after what is there */
  const reuse = (text: string) => {
    const before = localStorage.getItem(draftKey(session.id))?.trimEnd();
    localStorage.setItem(draftKey(session.id), before ? `${before}\n\n${text}` : text);
    setRefills((n) => n + 1);
  };

  const draw = (b: Block, i: number): React.ReactNode => {
    switch (b.kind) {
      case "user":
        return (
          <Said
            item={b}
            session={session.id}
            commands={info?.commands ?? []}
            profiles={profiles}
            onHold={setPicked}
            toQuoted={(text) => toQuoted(text, b.itemIndex)}
          />
        );
      case "session_received": {
        const flow = b.reply && isWorkflowSender(b.sender) ? workflows.find((w) => w.id === b.sender.id) : undefined;
        return flow ? <WorkflowRow workflow={flow} onOpen={onWorkflow} /> : <Received item={b} />;
      }
      case "agent": {
        const actions = <Taking text={b.text} onReply={operate ? () => reply(quotable(b.text)) : undefined} />;
        const end = ends.get(i);
        return (
          <div className="group flex min-w-0 flex-col gap-0.5">
            <div data-said className="min-w-0">
              <Markdown text={b.text} />
            </div>
            {end === undefined ? null : end && saysSomething(end) ? (
              <TurnStatsRow stats={end.stats} stopReason={end.stopReason} actions={actions} endedAt={end.endedAt} changes={end.changes} />
            ) : (
              actions
            )}
          </div>
        );
      }
      case "thought":
        return (
          <ThoughtFold>
            <Markdown text={b.text} />
          </ThoughtFold>
        );
      case "tools": {
        const tool = b.tools[0].tool;
        const child = b.delegate ? sessions.get(delegatedSession(tool) ?? "") : undefined;
        if (child) {
          return (
            <ChildCard
              title={child.title}
              chip={{ logo: <AgentLogo agent={child.agent} className="size-3" />, text: profileName(child) }}
              subtitle={child.branch}
              state={sessionAsChild(child.status)}
              openLabel={t("subagent.openPane", { title: child.title })}
              onOpen={() => go({ page: "session", session: child.id })}
              stopLabel=""
            />
          );
        }
        const flow = b.workflow ? workflows.find((w) => w.id === requestedWorkflow(tool.result)) : undefined;
        if (flow) return <WorkflowRow workflow={flow} onOpen={onWorkflow} />;
        return <ToolCalls tools={b.tools} tasks={b.tasks} />;
      }
      case "plan":
        return <PlanCard entries={b.entries} />;
      case "stats":
        return (
          <div className="group flex flex-col gap-3">
            {!attached.has(i) && saysSomething(b) && (
              <TurnStatsRow stats={b.stats} error={b.error} stopReason={b.stopReason} endedAt={b.endedAt} changes={b.changes} />
            )}
            {i < blocks.length - 1 && <div className="h-px bg-border" />}
          </div>
        );
      case "reset":
        return <ContextReset note={b.note} />;
      case "notice":
        return <Notice item={b} />;
      case "background_result":
        return <BackgroundTaskCall result={b} />;
      case "question":
        return <QuestionCall item={b} itemIndex={b.itemIndex} active={null} />;
      case "subagent": {
        const title = b.title || t("subagent.defaultTitle");
        const took = b.startedAt !== null && b.endedAt !== null ? b.endedAt - b.startedAt : 0;
        return (
          <ChildCard
            title={title}
            chip={{ text: null }}
            subtitle={b.description === title ? null : b.description}
            state={{ state: b.state, stopReason: b.stopReason, hasPermission: false, handedBack: b.handedBack ?? false }}
            time={took >= 100 ? seconds(took) : null}
            openLabel=""
            stopLabel=""
          />
        );
      }
      case "subagent_handback":
        return <Folded Icon={CornerUpLeft} title={t("subagent.handbackTitle")} text={b.message} />;
      default:
        return null;
    }
  };

  return (
    <div className="flex min-h-0 grow flex-col">
      <ToolText value={TOOL_TEXT}>
        <TurnChangesContext value={openChanges}>
          <div
            ref={setScroller}
            onScroll={(e) => {
              const el = e.currentTarget;
              const end = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
              setFollowing(end);
              // From here on what is drawn begins at the same place, so nothing leaves from above what is read
              if (!end && first === null) setFirst(start);
              if (!end && el.scrollTop < EARLIER_WITHIN) earlier();
            }}
            className="flex min-h-0 grow flex-col gap-4 overflow-x-hidden overflow-y-auto overscroll-contain px-4 pt-4 pb-3 [overflow-anchor:none]"
          >
            {start > 0 ? (
              <button type="button" onClick={earlier} className="h-11 shrink-0 rounded-lg text-xs text-muted-foreground active:bg-accent">
                {t("remote.earlier")}
              </button>
            ) : (
              log?.cut && <p className="text-xs text-muted-foreground">{t("remote.cut")}</p>
            )}
            {blocks.length === 0 && <p className="text-muted-foreground">{t("remote.noMessages")}</p>}
            {blocks.slice(start).map((b, k) => {
              const i = start + k;
              const node = draw(b, i);
              const day = days.get(i);
              return (
                node && (
                  <div key={b.itemIndex} data-item={b.itemIndex} className="flex min-w-0 shrink-0 flex-col gap-4">
                    {day !== undefined && <TimeDivider at={day} />}
                    {node}
                  </div>
                )
              );
            })}
            {working && (
              <div className="flex shrink-0 items-center gap-3 font-mono text-xs text-muted-foreground tabular">
                <span className="font-sans">
                  <Working label={t(workingLabel(items))} resting={workingLabel(items) === "message.waitingSubagents"} />
                </span>
                {info?.started != null && <LiveElapsed startedAt={info.started} elapsedMs={0} title={t("transcript.elapsed")} />}
              </div>
            )}
          </div>
        </TurnChangesContext>
      </ToolText>
      <div className="relative">
        {selection && (
          <div className="absolute inset-x-0 bottom-3 z-10 flex justify-center">
            {/* Down here, since a phone puts its own menu at the selection */}
            <button
              type="button"
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                document.getSelection()?.removeAllRanges();
                reply(selection.text);
              }}
              className="flex h-10 items-center gap-2 rounded-lg border bg-popover px-3.5 text-popover-foreground shadow-md active:bg-accent"
            >
              <Reply className="size-4" aria-hidden />
              {t("message.replySelection")}
            </button>
          </div>
        )}
        {!following && !selection && (
          <div className="absolute inset-x-0 bottom-3 flex justify-center [&>button]:size-10">
            <ToBottomButton
              unseen={seen !== count}
              label={t("transcript.scrollToBottom")}
              title={t(seen !== count ? "transcript.newBelow" : "transcript.scrollToBottom")}
              onClick={() => setFollowing(true)}
            />
          </div>
        )}
      </div>
      <Asks session={session} waiting={waiting} asking={asking} operate={operate} />
      {operate ? (
        <Composer
          key={refills}
          session={session}
          sessions={sessionsList}
          asking={waiting.some((w) => w.kind === "question")}
          info={info}
          quote={quote}
          replies={replies}
          onQuote={changeQuote}
          onSent={onSent}
          onDetails={onDetails}
        />
      ) : (
        <p className="shrink-0 border-t px-4 pt-3 pb-[calc(var(--home)+0.75rem)] text-xs leading-relaxed text-muted-foreground">{t("remote.viewing")}</p>
      )}
      <Sheet title={lastPicked.current} open={picked !== null} onClose={() => setPicked(null)}>
        <SheetRow
          icon={<Copy className={ICON} aria-hidden />}
          label={t("message.copy")}
          onClick={() => {
            void navigator.clipboard.writeText(picked!);
            setPicked(null);
          }}
        />
        {operate && (
          <SheetRow
            icon={<Reply className={ICON} aria-hidden />}
            label={t("message.reply")}
            onClick={() => {
              const text = quotable(picked!);
              setPicked(null);
              // The sheet gives the focus back as it goes
              setTimeout(() => reply(text), 200);
            }}
          />
        )}
        {operate && (
          <SheetRow
            icon={<TextCursorInput className={ICON} aria-hidden />}
            label={t("remote.reuse")}
            onClick={() => {
              reuse(picked!);
              setPicked(null);
            }}
          />
        )}
        {shares() && (
          <SheetRow
            icon={<Share className={ICON} aria-hidden />}
            label={t("remote.share")}
            onClick={() => {
              void shareText(picked!);
              setPicked(null);
            }}
          />
        )}
      </Sheet>
    </div>
  );
}

/** What can be done with an answer */
function Taking({ text, onReply }: { text: string; onReply?: () => void }) {
  const t = useT();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(timer);
  }, [done]);
  return (
    <div className="-ml-2.5 flex">
      <IconButton
        Icon={done ? Check : Copy}
        label={t(done ? "message.copied" : "message.copy")}
        onClick={() => void navigator.clipboard.writeText(text).then(() => setDone(true))}
        className="size-10"
        iconClassName={done ? "size-4 text-working" : "size-4"}
      />
      {onReply && <IconButton Icon={Reply} label={t("message.reply")} onClick={onReply} className="size-10" iconClassName="size-4" />}
      {shares() && <IconButton Icon={Share} label={t("remote.share")} onClick={() => void shareText(text)} className="size-10" iconClassName="size-4" />}
    </div>
  );
}

/** Another session, by its address. Opens it when this phone can */
function Peer({ peer, className }: { peer: SessionPeer; className?: string }) {
  const go = useGo();
  const known = useContext(Sessions).has(peer.id);
  const shown = <span className={SESSION_MENTION}>@{sessionAddress(peer)}</span>;
  if (!known) return <span className={className}>{shown}</span>;
  return (
    <button type="button" onClick={() => go({ page: "session", session: peer.id })} className={className}>
      {shown}
    </button>
  );
}

function Received({ item }: { item: Extract<TranscriptItem, { kind: "session_received" }> }) {
  const t = useT();
  return (
    <Folded
      Icon={item.reply ? Reply : Mail}
      title={t(item.reply ? "transcript.sessionReplyReceived" : "transcript.sessionMessageReceived")}
      text={item.text}
      status={<Peer peer={item.sender} className="block max-w-40 truncate text-xs" />}
    />
  );
}

/** A message that is not the person's nor the answer: its text on opening */
function Folded({ Icon, title, text, status }: { Icon: typeof Mail; title: string; text: string; status?: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={TOOL_FRAME}>
      <ToolDisclosure icon={Icon} title={title} titleClassName="text-xs" status={null} open={open} onToggle={text ? () => setOpen((o) => !o) : undefined}>
        <div className="flex flex-col items-start gap-2 border-t px-3 py-2.5 text-xs">
          {status}
          <Markdown text={text} />
        </div>
      </ToolDisclosure>
    </div>
  );
}

function Said({
  item,
  session,
  commands,
  profiles,
  onHold,
  toQuoted,
}: {
  item: Extract<TranscriptItem, { kind: "user" }>;
  session: string;
  commands: { name: string }[];
  profiles: Profile[];
  /** Its text was held */
  onHold: (text: string) => void;
  /** Go to what is quoted; false when it is not in this conversation */
  toQuoted: (quote: string) => boolean;
}) {
  const t = useT();
  const computer = useComputer();
  const [open, setOpen] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const { text, recipient, attachments = [] } = item;
  const split = splitQuote(text);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const recipients = recipient ? [{ id: recipient.id, address: sessionAddress(recipient) }] : (item.profiles ?? []);
  const images = attachments.filter((f) => f.kind === "image" && f.ref);
  const others = attachments.filter((f) => !images.includes(f));
  const photos = images.map((f: AttachmentPreview): Shown => ({
    src: urlOf(computer, `/api/image?session=${encodeURIComponent(session)}&event=${f.ref!.event}&index=${f.ref!.index}`),
    crossOrigin: computer ? "use-credentials" : undefined,
  }));
  return (
    <div className="flex max-w-[85%] flex-col items-end gap-1.5 self-end">
      {images.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1.5">
          {photos.map((photo, i) => (
            <button
              key={photo.src}
              type="button"
              aria-label={t("remote.openImage")}
              onClick={() => setOpen(i)}
              className={cn("overflow-hidden rounded-xl border bg-muted", photos.length > 1 ? "size-32" : "h-48 w-40")}
            >
              <img {...photo} alt="" loading="lazy" className="size-full object-cover" />
            </button>
          ))}
          <PhotoViewer photos={photos} at={open} onAt={setOpen} />
        </div>
      )}
      {others.length > 0 && (
        <div className="flex max-w-full flex-wrap justify-end gap-1.5">
          {others.map((f, i) => (
            <span key={i} className="flex max-w-full items-center gap-1.5 rounded-md border bg-card px-2 py-1 text-xs text-muted-foreground">
              <Paperclip className="size-3 shrink-0" aria-hidden />
              <span className="min-w-0 truncate font-mono">{f.name}</span>
            </span>
          ))}
        </div>
      )}
      {(text || recipient) && (
        <div className="flex max-w-full min-w-0 items-end gap-2">
          {item.at ? <SentAt at={item.at} /> : null}
          <Held onHold={() => onHold(text)} className="min-w-0">
            <PromptBubble lang={contentLang(text)} expanded={expanded} setExpanded={setExpanded}>
              {/* The leading address is not part of what was sent: show it, unless the text already names the session */}
              {recipient && !recipientMentions(text, recipients) && (
                <>
                  <Peer peer={recipient} />{" "}
                </>
              )}
              {split && (
                <button
                  type="button"
                  aria-expanded={quoteOpen}
                  onClick={() => {
                    if (quoteOpen || !toQuoted(split.quote)) setQuoteOpen(!quoteOpen);
                  }}
                  className="mb-1.5 flex w-full items-start gap-2 rounded-md bg-background/60 px-2 py-1.5 text-left text-xs text-muted-foreground"
                >
                  <Reply className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  <span className={cn("min-w-0 grow", !quoteOpen && "line-clamp-3")}>{quoteOpen ? split.quote : compactQuote(split.quote)}</span>
                </button>
              )}
              <MarkedText text={split ? split.rest : text} recipients={recipients} commands={commands} profiles={profiles} />
            </PromptBubble>
          </Held>
        </div>
      )}
    </div>
  );
}

function Details({
  session,
  info,
  workflows,
  open,
  onClose,
  onWorkflow,
  onManage,
  onGone,
}: Props & {
  open: boolean;
  onClose: () => void;
  onWorkflow: (id: string) => void;
  onManage: (step: Managing["step"]) => void;
  onGone: () => void;
}) {
  const t = useT();
  const manages = useManages();
  const rows: [string, React.ReactNode][] = [
    [
      t("remote.profile"),
      <span key="p" className="flex items-center justify-end gap-1.5">
        <AgentLogo agent={session.agent} />
        {profileName(session)}
      </span>,
    ],
  ];
  if (session.folder) rows.push([t("remote.folder"), <span className="font-mono text-xs">{session.folder}</span>]);
  if (session.branch) rows.push([t("remote.branch"), <span className="font-mono text-xs">{session.branch}</span>]);
  if (info?.used && info.size)
    rows.push([
      t("remote.context"),
      <span className="font-mono text-xs tabular">{`${tokens(info.used)} / ${tokens(info.size)} (${Math.round((info.used / info.size) * 100)}%)`}</span>,
    ]);
  return (
    <Sheet title={session.title} open={open} onClose={onClose}>
      <dl className="flex flex-col px-2">
        {rows.map(([label, value]) => (
          <div key={label} className="flex min-h-10 items-center justify-between gap-6 py-1.5">
            <dt className="shrink-0 text-xs text-muted-foreground">{label}</dt>
            <dd className="min-w-0 text-right wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
      {workflows.length > 0 && (
        <div className="mt-1 flex flex-col gap-1.5 border-t p-2">
          {[...workflows].reverse().map((w) => (
            <WorkflowRow key={w.id} workflow={w} onOpen={onWorkflow} />
          ))}
        </div>
      )}
      {manages && (
        <div className="mt-1 border-t pt-1">
          <ManageRows session={session} onStep={onManage} onDone={onClose} onGone={onGone} />
        </div>
      )}
    </Sheet>
  );
}
