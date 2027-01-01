// The person's own messages, and messages to and from other sessions

import { plainOf } from "@/lib/computerMark";
import type { AttachmentPreview } from "@/lib/attachments";
import { sentMentions } from "@/lib/mention";
import type { SlashCommand } from "@/lib/types";
import { recipientMentions, recipientProfile, sessionAddress, type SessionPeer, type SessionRecipient } from "@/lib/sessionAddress";
import { compactQuote, splitQuote } from "@/lib/quote";
import { useState } from "react";
import { contentLang, useT } from "@/i18n";
import { ChevronRight, Mail, Reply } from "lucide-react";
import { cn } from "@/lib/utils";
import { isListedRecord, useStore } from "@/state/store";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { TranscriptItem } from "@/state/transcript";
import { commandAt } from "./Slash";
import { FileChip, type Mark, MarkedParts, MentionLabel } from "./MentionChip";
import { ProfileMention, sessionIcon } from "./ProfileMention";
import { PromptBubble } from "./transcriptParts";
import { Marked } from "./Marked";
import { MENTION } from "./chip";
import { agentName, StatusIcon, statusLabelKey } from "../icons";
import { fullTime, hhmm } from "./TranscriptTime";
import { isWorkflowSender } from "./workflowParts";
import { WorkflowDone } from "./WorkflowCard";

/** A sent message, with the slash command at its start in blue and what it names with @ as blocks */
function MentionText({
  text,
  recipient,
  profiles,
  attachments,
  commands,
}: {
  text: string;
  recipient?: SessionPeer;
  profiles?: SessionRecipient[];
  attachments: readonly AttachmentPreview[];
  commands: SlashCommand[];
}) {
  const marks: Mark[] = [];
  const head = (commandAt(text, commands)?.name.length ?? -1) + 1;
  if (head > 0) marks.push({ start: 0, end: head, node: <span className="text-command">{text.slice(0, head)}</span> });
  for (const token of recipientMentions(text, recipient ? [{ id: recipient.id, address: sessionAddress(recipient) }] : (profiles ?? []))?.tokens ?? []) {
    const node = recipient ? (
      <SessionMention peer={recipient} />
    ) : (
      <ProfileMention name={recipientProfile(token) ?? ""} text={text.slice(token.start, token.end)} />
    );
    marks.push({ ...token, node });
  }
  for (const file of sentMentions(text, attachments)) marks.push({ ...file, node: <FileChip skill={file.skill} text={text.slice(file.start, file.end)} /> });
  return <MarkedParts text={text} marks={marks} />;
}

const NO_ATTACHMENTS: AttachmentPreview[] = [];

export function UserPrompt({
  text,
  recipient,
  profiles,
  attachments = NO_ATTACHMENTS,
  commands,
  query,
  active,
  expanded,
  setExpanded,
  toQuoted,
}: {
  text: string;
  recipient?: SessionPeer;
  profiles?: SessionRecipient[];
  attachments?: readonly AttachmentPreview[];
  commands: SlashCommand[];
  query: string;
  active: number | null;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
  /** Go to what is quoted; false when it is not in this conversation, and the quote opens here instead */
  toQuoted?: (quote: string) => boolean;
}) {
  const revealingMatch = active !== null;
  // A reply carries what it is about, and a side-chat question the answer: shown as a card (not while finding, so matches line up with the text)
  const split = query ? null : splitQuote(text);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const mentioned = !!recipient && !!recipientMentions(text, [{ id: recipient.id, address: sessionAddress(recipient) }]);

  return (
    <PromptBubble lang={contentLang(text)} expanded={expanded} setExpanded={setExpanded} revealing={revealingMatch}>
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
          onClick={() => {
            if (quoteOpen || !toQuoted?.(split.quote)) setQuoteOpen(!quoteOpen);
          }}
          className="mb-1.5 flex w-full items-start gap-2 rounded-md bg-background/60 px-2 py-1 text-left text-xs text-muted-foreground"
        >
          <Reply className="mt-0.5 size-3 shrink-0" aria-hidden />
          <span className={cn("min-w-0 grow", !quoteOpen && "line-clamp-3")}>{quoteOpen ? split.quote : compactQuote(split.quote)}</span>
        </button>
      )}
      <span data-said>
        {query ? (
          <Marked text={text} query={query} active={active} />
        ) : (
          <MentionText text={split ? split.rest : text} recipient={recipient} profiles={profiles} attachments={attachments} commands={commands} />
        )}
      </span>
    </PromptBubble>
  );
}

/** `compact` keeps it on one line, cut short, for a header row that has other things beside it */
function SessionMention({ peer, compact = false }: { peer: SessionPeer; compact?: boolean }) {
  const tr = useT();
  const record = useStore((s) => {
    const r = s.records[peer.id];
    return r && isListedRecord(r) ? r : null;
  });
  const text = `@${sessionAddress(peer)}`;
  const className = cn(
    MENTION.agent,
    "px-1.5",
    compact ? "block max-w-[40%] shrink-0 truncate whitespace-nowrap" : "min-w-0 box-decoration-clone wrap-anywhere",
  );
  if (record === null) {
    return (
      <span data-session-mention className={className}>
        <MentionLabel icon={sessionIcon(undefined)} text={text} />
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
            // A button is as tall as its line, unlike the blocks in running text
            !compact && "inline py-0 leading-5",
            "cursor-pointer text-left hover:bg-mention-agent/20 focus-visible:outline focus-visible:-outline-offset-1 focus-visible:outline-ring",
          )}
          onClick={() => void useStore.getState().switchToSession(peer.id).catch(console.error)}
        >
          <MentionLabel icon={sessionIcon(record.agent)} text={text} />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="flex max-w-80 flex-col gap-0.5">
        <span className="font-medium wrap-anywhere">{record.title}</span>
        <span className="flex items-center gap-1.5">
          <StatusIcon status={record.status} chat={record.chat} className="size-3" />
          {tr(statusLabelKey(record.status, record.chat))}
        </span>
        <span className="opacity-80">
          {agentName(record.agent)} · {plainOf(record.profile)}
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

export function SessionReceived({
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
