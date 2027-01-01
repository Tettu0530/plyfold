import { ChevronDown, ChevronUp, Reply, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { PLAIN_TEXT } from "@/lib/fields";
import { useT } from "@/i18n";
import { money } from "@/lib/format";
import { isImeKey } from "@/lib/keys";
import { useReducedMotion } from "@/lib/reducedMotion";
import type { SessionDetails, SlashCommand } from "@/lib/types";
import { findQuoted } from "@/lib/quote";
import { cn } from "@/lib/utils";
import { findMatches, MIN_QUERY } from "@/state/find";
import { lastConversationItemIndex, type TranscriptItem, type TurnChanges } from "@/state/transcript";
import type { Attached } from "@/lib/attachments";
import { Working, workingLabel } from "./MessageActions";
import { WindowToolText } from "./ToolCall";
import { ToolText } from "./ToolCalls";
import { type Reading, ReadingMessages } from "./ReadingMessages";
import { type State, useStore } from "@/state/store";
import { useHeldSelector, useVisible } from "@/lib/visibility";
import { dayOf } from "./TranscriptTime";
import { updateSegments, type SegmentsCache } from "@/state/toolGroups";
import { ToBottomButton, TurnChangesContext, TurnStatsRow } from "./transcriptParts";
import { LazyContext, type Stick, useLazyApi } from "./transcriptLazy";
import { type Block, Segment } from "./TranscriptSegment";
import { useSaidSelection } from "./useSaidSelection";

/** The reply button of a selection: how tall it is with the gap to the text, and how near the edges it may come */
const REPLY_ROOM = 36;
const REPLY_EDGE = 72;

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

const NO_COMMANDS: SlashCommand[] = [];
/** Within this many px of the end counts as being at the end (the same rule that makes the view follow new output) */
const NEAR_END = 48;
/** Whether there is more than fits */
const scrolls = (el: HTMLElement) => el.scrollHeight - el.clientHeight > 2;
/** How quickly following catches up with new output: the time constant of the glide, in ms */
const FOLLOW_MS = 75;

export function Transcript({
  items: savedItems,
  info,
  streaming,
  busy = streaming,
  startup,
  startingPrompt,
  onResend,
  onReply,
  onQuote,
  onSendBack,
  compact = false,
  commands = NO_COMMANDS,
  base,
  sessionId,
  liveSessionId = sessionId,
  quiet = false,
  reading = null,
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
  /** Quote a message, or the part of it that is selected, in this session's input */
  onReply?: (text: string) => void;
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
  /** The conversation is not read yet (see useReading) */
  reading?: Reading | null;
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
    const el = scroller.current;
    // With nothing to scroll there is no way up, and no scroll would come to say the end was reached again
    if (!el || !scrolls(el)) return;
    atBottom.current = false;
    cancelAnimationFrame(followFrame.current);
    followFrame.current = 0;
    setAwayFromBottom(el.scrollHeight - el.scrollTop - el.clientHeight >= NEAR_END);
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
  const clearPointer = useRef<(() => void) | null>(null);
  useEffect(() => () => clearPointer.current?.(), []);
  const onPointerDown = () => {
    pointerDown.current = true;
    lastInput.current = performance.now();
    clearPointer.current?.();
    const up = () => {
      pointerDown.current = false;
      lastInput.current = performance.now();
      clearPointer.current?.();
    };
    const cleanup = () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (clearPointer.current === cleanup) clearPointer.current = null;
    };
    clearPointer.current = cleanup;
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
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

  // The message a quote was taken from: drawn wherever it is, then scrolled to
  const [quoted, setQuoted] = useState<{ index: number; n: number } | null>(null);
  const itemsNow = useRef(items);
  itemsNow.current = items;
  const toQuoted = useCallback((quote: string, before: number) => {
    const index = findQuoted(itemsNow.current, quote, before);
    if (index !== null) setQuoted((cur) => ({ index, n: (cur?.n ?? 0) + 1 }));
    return index !== null;
  }, []);
  useEffect(() => {
    const item = quoted && scroller.current?.querySelector<HTMLElement>(`[data-find-item="${quoted.index}"]`);
    if (!item) return;
    leave();
    item.scrollIntoView({ block: item.offsetHeight > (scroller.current?.clientHeight ?? 0) ? "start" : "center" });
    item.animate?.([{ opacity: 0.35 }, { opacity: 1 }], { duration: 600, easing: "ease-out" });
  }, [quoted]);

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

  // It can also come to fit while scrolled up (a folded block, a taller pane), which sends no scroll when it was at the top
  useEffect(() => {
    if (!root || !awayFromBottom || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (scrolls(root)) return;
      atBottom.current = true;
      setAwayFromBottom(false);
      setUnseen(false);
    });
    observer.observe(root);
    for (const child of root.children) observer.observe(child);
    return () => observer.disconnect();
  }, [root, awayFromBottom]);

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

  // Read once for the session instead of subscribing 4 times per Segment across hundreds of turns
  const sessionRecord = useStore((s) => (sessionId ? s.records[sessionId] : undefined));
  const canAsk = !!sessionRecord && !sessionRecord.side_of && !sessionRecord.review;
  const canRewindFiles = !!sessionRecord && !!sessionRecord.worktree_path && !sessionRecord.chat;
  const ownProfile = sessionRecord?.profile;
  const canCompareForks = !!sessionRecord && !sessionRecord.chat && !!sessionRecord.repo_path;
  // Segments are cut at each user message; unchanged prefix turns keep their array identity so Segment memo skips them
  const segmentsCacheRef = useRef<SegmentsCache | null>(null);
  const segmented = useMemo(() => {
    const next = updateSegments(segmentsCacheRef.current, items);
    segmentsCacheRef.current = next;
    return next;
  }, [items]);
  const segments = segmented.segments;
  // Where the day changes: each turn's start is its message's send time, or else its end less the time taken.
  // Reuse prefix dividers when prefix segments were reused verbatim.
  const dividersCacheRef = useRef<{ dividers: (number | null)[]; runningDays: (number | null)[] }>({ dividers: [], runningDays: [] });
  const dividers = useMemo(() => {
    const prev = dividersCacheRef.current;
    const reuse = Math.min(segmented.reusedCount, prev.dividers.length, segments.length);
    const out = reuse > 0 ? prev.dividers.slice(0, reuse) : [];
    const runningDays = reuse > 0 ? prev.runningDays.slice(0, reuse) : [];
    let previousDay: number | null = reuse > 0 ? runningDays[reuse - 1] : null;
    for (let i = reuse; i < segments.length; i++) {
      const segment = segments[i].blocks;
      const first = segment[0];
      const stats = segment.find((b): b is Extract<Block, { kind: "stats" }> => b.kind === "stats");
      const start =
        (first.kind === "user" || first.kind === "session_received" ? first.at : null) ??
        (stats?.endedAt != null ? stats.endedAt - (stats.stats?.elapsed_ms ?? 0) : null);
      if (start == null) {
        out.push(null);
        runningDays.push(previousDay);
        continue;
      }
      const day = dayOf(start);
      const show = day !== previousDay;
      previousDay = day;
      out.push(show ? start : null);
      runningDays.push(previousDay);
    }
    dividersCacheRef.current = { dividers: out, runningDays };
    return out;
  }, [segmented, segments]);
  const work = startup ? (startup === "reopening" ? "status.reopening" : "status.starting") : streaming ? workingLabel(items, quiet) : null;
  // The callbacks come from the parent as new closures on every render; the segments see steady ones
  const handlers = useRef({ onResend, onReply, onQuote, onSendBack });
  handlers.current = { onResend, onReply, onQuote, onSendBack };
  const hasResend = !!onResend;
  const quoteLabel = onQuote?.label;
  const sendBackLabel = onSendBack?.label;
  const resend = useMemo(
    () => (hasResend ? (text: string, attachments: Attached[]) => handlers.current.onResend?.(text, attachments) : undefined),
    [hasResend],
  );
  const canReply = !!onReply;
  const reply = useMemo(() => (canReply ? (text: string) => handlers.current.onReply?.(text) : undefined), [canReply]);
  const visible = useVisible();
  const selection = useSaidSelection(root, canReply && visible);
  const area = selection && root?.parentElement?.getBoundingClientRect();
  const scrolled = selection && root?.getBoundingClientRect();
  // Gone once the text is scrolled out of view
  const replyAt =
    selection && area && scrolled && selection.bottom > scrolled.top && selection.y < scrolled.bottom
      ? {
          left: Math.min(Math.max(selection.x - area.left, REPLY_EDGE), Math.max(REPLY_EDGE, area.width - REPLY_EDGE)),
          top:
            selection.y - REPLY_ROOM >= scrolled.top
              ? selection.y - REPLY_ROOM - area.top
              : Math.min(selection.bottom + 8, scrolled.bottom - REPLY_ROOM) - area.top,
        }
      : null;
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
        {reading && !startup && <ReadingMessages reading={reading} alone={items.length === 0} />}
        {items.length === 0 && !startup && !reading && <p className="m-auto text-xs text-muted-foreground">{tr("transcript.empty")}</p>}
        <ToolText.Provider value={WindowToolText}>
          <TurnChangesContext.Provider value={openTurnChanges}>
            <LazyContext.Provider value={lazy}>
              {segments.map((slice, s) => {
                const isLast = s === segments.length - 1;
                const first = slice.startIndex;
                const lastIndex = slice.endIndex;
                const inside = (index: number | null | undefined) => (index != null && index >= first && index <= lastIndex ? index : null);
                return (
                  <Segment
                    key={first}
                    dividerAt={dividers[s]}
                    blocks={slice.blocks}
                    isLast={isLast}
                    eager={s >= segments.length - 3}
                    pinned={inside(editing) != null || inside(current?.itemIndex) != null || inside(quoted?.index) != null}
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
                    canAsk={canAsk}
                    canRewindFiles={canRewindFiles}
                    ownProfile={ownProfile}
                    canCompareForks={canCompareForks}
                    onResend={resend}
                    onReply={reply}
                    toQuoted={toQuoted}
                    onQuote={quote}
                    onSendBack={sendBack}
                  />
                );
              })}
            </LazyContext.Provider>
          </TurnChangesContext.Provider>
        </ToolText.Provider>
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
      {replyAt && (
        <button
          type="button"
          // The text stays selected until the click
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            reply?.(selection!.text);
            document.getSelection()?.removeAllRanges();
          }}
          style={replyAt}
          className="absolute z-10 flex h-7 -translate-x-1/2 items-center gap-1.5 rounded-md border bg-popover px-2 text-xs whitespace-nowrap text-popover-foreground shadow-md hover:bg-accent"
        >
          <Reply className="size-3.5" aria-hidden />
          {tr("message.reply")}
        </button>
      )}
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
