import { CornerUpLeft, Diff, Ellipsis, Mail, Paperclip, Reply } from "lucide-react";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { AgentLogo } from "@/components/agentLogo";
import { ChildCard, sessionAsChild } from "@/components/pane/ChildCard";
import { SESSION_MENTION } from "@/components/pane/chip";
import { ActionRow, CopyButton, Working, workingLabel } from "@/components/pane/messageParts";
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
import { recipientMentions, sessionAddress, type SessionPeer } from "@/lib/sessionAddress";
import { delegatedSession, groupTools } from "@/state/toolGroups";
import { fromHistory, INTERRUPTED, type TranscriptItem } from "@/state/transcript";
import { Asks } from "./Asks";
import { Composer } from "./Composer";
import type { Info, Log, RemoteSession, RemoteWorkflow, Waiting } from "./feed";
import { Markdown, openLink } from "./Markdown";
import { MarkedText, useProfiles, type Profile } from "./mentions";
import { useComputer, useGo } from "./computers";
import { urlOf, type Failure } from "./send";
import { profileName } from "./status";
import { Empty, IconButton, Sheet, TopBar } from "./ui";
import { Sessions, WorkflowRow, WorkflowSheet } from "./Workflows";

type Block = ReturnType<typeof groupTools>[number];
type Stats = Extract<TranscriptItem, { kind: "stats" }>;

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
  onFailure: (failure: Failure | null) => void;
}

export function Conversation(props: Props) {
  const { session, waiting, asking, workflows, operate, onFailure } = props;
  const t = useT();
  const go = useGo();
  const [details, setDetails] = useState(false);
  const [flow, setFlow] = useState<string | null>(null);
  const openFlow = useCallback((id: string) => {
    setDetails(false);
    setFlow(id);
  }, []);
  return (
    <>
      <TopBar
        title={session.title}
        icon={
          <>
            <AgentLogo agent={session.agent} />
            <span className="ml-1.5 flex">
              <StatusIcon
                status={asking.length > 0 ? "awaiting_permission" : session.status}
                chat={session.chat}
                asking={waiting.some((w) => w.kind === "question")}
                className="size-3"
              />
            </span>
          </>
        }
        parent={{ page: "home" }}
      >
        {session.folder && <IconButton Icon={Diff} label={t("remote.changes")} onClick={() => go({ page: "changes", session: session.id })} />}
        <IconButton Icon={Ellipsis} label={t("remote.details")} onClick={() => setDetails(true)} />
      </TopBar>
      <Details {...props} open={details} onClose={() => setDetails(false)} onWorkflow={openFlow} />
      <WorkflowSheet workflow={workflows.find((w) => w.id === flow) ?? null} onClose={() => setFlow(null)} operate={operate} onFailure={onFailure} />
      <Body {...props} onDetails={() => setDetails(true)} onWorkflow={openFlow} />
    </>
  );
}

function Body(props: Props & { onDetails: () => void; onWorkflow: (id: string) => void }) {
  const { session, log, info, waiting, asking, workflows, operate, onFailure, onDetails, onWorkflow } = props;
  const t = useT();
  const sessions = useContext(Sessions);
  const profiles = useProfiles();
  const go = useGo();
  const events = log?.events;
  const items = useMemo(() => (events ? fromHistory(events).items : null), [events]);
  const blocks = useMemo(() => (items ? groupTools(items) : null), [items]);
  const [shown, setShown] = useState(PAGE);
  const scroller = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const [seen, setSeen] = useState(0);
  const working = session.status === "working" || session.status === "starting";
  const count = events?.length ?? 0;
  if (following && seen !== count) setSeen(count);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  }, [blocks, following, working]);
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

  if (!blocks || !items) return <Empty text={t("remote.loading")} />;
  const start = Math.max(0, blocks.length - shown);

  const draw = (b: Block, i: number): React.ReactNode => {
    switch (b.kind) {
      case "user":
        return <Said item={b} session={session.id} commands={info?.commands ?? []} profiles={profiles} />;
      case "session_received": {
        const flow = b.reply && isWorkflowSender(b.sender) ? workflows.find((w) => w.id === b.sender.id) : undefined;
        return flow ? <WorkflowRow workflow={flow} onOpen={onWorkflow} /> : <Received item={b} />;
      }
      case "agent": {
        const actions = (
          <ActionRow align="start">
            <CopyButton text={b.text} />
          </ActionRow>
        );
        const end = ends.get(i);
        return (
          <div className="group flex min-w-0 flex-col gap-0.5">
            <Markdown text={b.text} />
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
            ref={scroller}
            onScroll={(e) => {
              const el = e.currentTarget;
              setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 48);
            }}
            className="flex min-h-0 grow flex-col gap-3 overflow-x-hidden overflow-y-auto overscroll-contain px-3 pt-4 pb-3"
          >
            {start > 0 ? (
              <button
                type="button"
                onClick={() => setShown((n) => n + PAGE)}
                className="h-10 shrink-0 rounded-md text-xs text-muted-foreground active:bg-accent"
              >
                {t("remote.earlier")}
              </button>
            ) : (
              log?.cut && <p className="text-xs text-muted-foreground">{t("remote.cut")}</p>
            )}
            {blocks.length === 0 && <p className="text-xs text-muted-foreground">{t("remote.noMessages")}</p>}
            {blocks.slice(start).map((b, k) => {
              const i = start + k;
              const node = draw(b, i);
              const day = days.get(i);
              return (
                node && (
                  <div key={b.itemIndex} className="flex min-w-0 shrink-0 flex-col gap-3">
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
        {!following && (
          <div className="absolute inset-x-0 bottom-3 flex justify-center">
            <ToBottomButton
              unseen={seen !== count}
              label={t("transcript.scrollToBottom")}
              title={t(seen !== count ? "transcript.newBelow" : "transcript.scrollToBottom")}
              onClick={() => setFollowing(true)}
            />
          </div>
        )}
      </div>
      <Asks session={session} waiting={waiting} asking={asking} operate={operate} onFailure={onFailure} />
      {operate ? (
        <Composer
          session={session}
          sessions={[...sessions.values()]}
          asking={waiting.some((w) => w.kind === "question")}
          info={info}
          onFailure={onFailure}
          onSent={() => setFollowing(true)}
          onDetails={onDetails}
        />
      ) : (
        <p className="shrink-0 border-t px-4 pt-3 pb-[calc(var(--home)+0.75rem)] text-xs leading-relaxed text-muted-foreground">{t("remote.viewing")}</p>
      )}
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
}: {
  item: Extract<TranscriptItem, { kind: "user" }>;
  session: string;
  commands: { name: string }[];
  profiles: Profile[];
}) {
  const [expanded, setExpanded] = useState(false);
  const { text, recipient, attachments = [] } = item;
  const recipients = recipient ? [{ id: recipient.id, address: sessionAddress(recipient) }] : (item.profiles ?? []);
  const images = attachments.filter((f) => f.kind === "image" && f.ref);
  const others = attachments.filter((f) => !images.includes(f));
  return (
    <div className="flex max-w-[85%] flex-col items-end gap-1.5 self-end">
      {images.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1.5">
          {images.map((f: AttachmentPreview, i) => (
            <Photo key={i} path={`/api/image?session=${encodeURIComponent(session)}&event=${f.ref!.event}&index=${f.ref!.index}`} />
          ))}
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
          <PromptBubble lang={contentLang(text)} expanded={expanded} setExpanded={setExpanded}>
            {/* The leading address is not part of what was sent: show it, unless the text already names the session */}
            {recipient && !recipientMentions(text, recipients) && (
              <>
                <Peer peer={recipient} />{" "}
              </>
            )}
            <MarkedText text={text} recipients={recipients} commands={commands} profiles={profiles} />
          </PromptBubble>
        </div>
      )}
    </div>
  );
}

function Photo({ path }: { path: string }) {
  const t = useT();
  const computer = useComputer();
  // Another computer sends it only to a request that says which page it is from
  const image = { src: urlOf(computer, path), alt: "", crossOrigin: computer ? ("use-credentials" as const) : undefined };
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" aria-label={t("remote.openImage")} onClick={() => setOpen(true)} className="size-28 overflow-hidden rounded-lg border bg-muted">
        <img {...image} loading="lazy" className="size-full object-cover" />
      </button>
      <Sheet title={t("remote.image")} open={open} onClose={() => setOpen(false)}>
        <img {...image} className="mx-auto max-h-[70vh] max-w-full object-contain" />
      </Sheet>
    </>
  );
}

function Details({ session, info, workflows, open, onClose, onWorkflow }: Props & { open: boolean; onClose: () => void; onWorkflow: (id: string) => void }) {
  const t = useT();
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
    </Sheet>
  );
}
