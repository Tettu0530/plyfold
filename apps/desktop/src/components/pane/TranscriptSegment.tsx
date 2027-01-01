import type { SlashCommand, TurnStats } from "@/lib/types";
import { memo, useContext, useEffect, useRef, useState } from "react";
import { useStore } from "@/state/store";
import type { TranscriptBlock } from "@/state/toolGroups";
import { type Attached, resendable } from "@/lib/attachments";
import { INTERRUPTED, type TranscriptItem } from "@/state/transcript";
import { useT } from "@/i18n";
import { recipientMentions } from "@/lib/sessionAddress";
import { cn } from "@/lib/utils";
import { ContextReset, Notice, PlanCard, ThoughtFold, TurnStatsRow } from "./transcriptParts";
import { Markdown } from "./Markdown";
import { CAN_LAZY, DEFAULT_HEIGHT, LazyContext } from "./transcriptLazy";
import { SentAt, TimeDivider } from "./TranscriptTime";
import { loadPromptImage } from "../ImagePreview";
import { SentAttachments } from "./Attachments";
import { ActionRow, AskSideButton, CopyButton, EditBox, ForkButton, QuoteButton, ReplyButton, SendBackButton, UserActions } from "./MessageActions";
import { SessionReceived, UserPrompt } from "./transcriptMessages";
import { DelegateCall } from "./DelegatedSession";
import { WorkflowCall } from "./WorkflowCard";
import { MailCall } from "./MailCall";
import { BackgroundTaskCall, ToolCalls } from "./ToolCalls";
import { ShellBlock } from "./ShellBlock";
import { QuestionCall } from "./QuestionCall";
import { SubagentCall, SubagentEventCard, SubagentHandbackCall } from "./ToolCall";

/**
 * A turn that used no tokens at all: a command the agent answers by itself, without the model (/usage, /context…).
 * Only when the agent reports usage; without it nothing is known
 */
export function usedNoTokens(stats: TurnStats | null): boolean {
  const u = stats?.usage;
  return !!u && u.input + u.cached_read + u.cached_write + u.output === 0;
}

const Thought = memo(function Thought({ text, growing }: { text: string; growing: boolean }) {
  // Settings → Thinking: start expanded or collapsed
  return (
    <ThoughtFold defaultOpen={useStore.getState().settings.thoughts_expanded === true}>
      <Markdown text={text} incremental={growing} />
    </ThoughtFold>
  );
});

/**
 * Tool calls that follow one another share a summary; any other item (a message, thinking, a plan) ends the run, so each
 * summary sits where those calls happened in the conversation.
 */
export type Block = TranscriptBlock;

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
  canAsk: boolean;
  canRewindFiles: boolean;
  ownProfile?: string;
  canCompareForks: boolean;
  onResend?: (text: string, attachments: Attached[]) => void;
  /** Quote a message in this session's own input */
  onReply?: (text: string) => void;
  /** Go to where the quote at the start of a message was taken from. False when it is not in this conversation */
  toQuoted: (quote: string, itemIndex: number) => boolean;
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
export const Segment = memo(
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
    canAsk,
    canRewindFiles,
    ownProfile,
    canCompareForks,
    onResend,
    onReply,
    toQuoted,
    onQuote,
    onSendBack,
  }: SegmentProps) {
    const tr = useT();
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
                    return;
                  }
                  // The profiles still named after an edit
                  const profiles = b.profiles?.filter((p) => recipientMentions(text, [p]));
                  if (profiles?.length && sessionId) void useStore.getState().sendTo(sessionId, profiles, text, attachments);
                  else onResend?.(text, attachments);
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
                              profiles={b.profiles}
                              attachments={b.attachments}
                              commands={commands}
                              query={finding ? find.query : ""}
                              active={finding ? occurrenceIn(b.itemIndex) : null}
                              expanded={promptExpanded}
                              setExpanded={setPromptExpanded}
                              toQuoted={(quote) => toQuoted(quote, b.itemIndex)}
                            />
                          </div>
                        )}
                        {onResend && (
                          <UserActions
                            text={b.text}
                            busy={busy}
                            onReply={b.text ? onReply : undefined}
                            onEdit={() => setEditing(b.itemIndex)}
                            onResend={() => void resend(b.text)}
                            rewind={
                              canAsk && sessionId && !b.recipient && !b.profiles
                                ? {
                                    files: canRewindFiles,
                                    onRewind: (files) =>
                                      void resendable(b.attachments ?? [], loadPromptImage).then((attachments) =>
                                        useStore.getState().rewindSession(sessionId, b.itemIndex, files, attachments),
                                      ),
                                  }
                                : undefined
                            }
                          />
                        )}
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
                    {onReply && <ReplyButton text={b.text} onReply={onReply} />}
                    {canAsk && sessionId && (
                      <AskSideButton text={b.text} label={tr("side.ask")} onAsk={(text) => void useStore.getState().askSideChat(sessionId, text)} />
                    )}
                    {canAsk && sessionId && ownProfile && (
                      <ForkButton
                        busy={busy}
                        profile={ownProfile}
                        compare={canCompareForks}
                        onFork={(profiles, prompt) => void useStore.getState().forkAtReply(sessionId, b.itemIndex, profiles, prompt)}
                      />
                    )}
                    {onQuote && <QuoteButton text={b.text} label={onQuote.label} onQuote={onQuote.run} />}
                    {onSendBack && <SendBackButton text={b.text} label={onSendBack.label} onSend={onSendBack.run} />}
                  </ActionRow>
                );
                const st = statsOf.get(i);
                return (
                  <div key={b.itemIndex} data-find-item={b.itemIndex} className="group flex flex-col gap-0.5">
                    <div data-said className="min-w-0">
                      <Markdown
                        text={b.text}
                        streaming={streaming && b.itemIndex === lastItem}
                        base={base}
                        needle={finding ? find.query : undefined}
                        activeOccurrence={occurrenceIn(b.itemIndex)}
                      />
                    </div>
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
                return <Thought key={b.itemIndex} text={b.text} growing={streaming && b.itemIndex === lastItem} />;
              case "tools":
                if (b.delegate) return <DelegateCall key={b.itemIndex} tool={b.tools[0].tool} parentId={sessionId} />;
                if (b.workflow) return <WorkflowCall key={b.itemIndex} tool={b.tools[0].tool} parentId={sessionId} />;
                if (b.mail) return <MailCall key={b.itemIndex} tool={b.tools[0].tool} />;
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
                return <PlanCard key={b.itemIndex} entries={b.entries} />;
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
              case "reset":
                return (
                  <ContextReset
                    key={b.itemIndex}
                    note={b.note}
                    onEarlier={b.itemIndex === 0 && sessionId ? () => useStore.getState().showEarlier(sessionId) : undefined}
                  />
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
