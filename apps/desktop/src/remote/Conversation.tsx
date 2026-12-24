import {
  ArrowDown,
  Brain,
  ChevronRight,
  CircleQuestionMark,
  CircleX,
  Clock,
  Diff,
  Ellipsis,
  Info as InfoIcon,
  ListChecks,
  Paperclip,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { AgentLogo, Spinner } from "@/components/agentLogo";
import { useT } from "@/i18n";
import type { AttachmentPreview } from "@/lib/attachments";
import { tokens } from "@/lib/format";
import { fromHistory, type ToolCall, type TranscriptItem } from "@/state/transcript";
import { Asks } from "./Asks";
import { Composer } from "./Composer";
import type { Info, Log, RemoteSession, Waiting } from "./feed";
import { CopyButton, Markdown } from "./Markdown";
import { go } from "./nav";
import type { Failure } from "./send";
import { Status } from "./status";
import { Tools } from "./Tools";
import { Empty, IconButton, Plus, Sheet, TopBar } from "./ui";

type Stats = Extract<TranscriptItem, { kind: "stats" }>;
type Block = { kind: "tools"; tools: ToolCall[] } | { kind: "end"; stats: Stats; answer: string } | { kind: "item"; item: TranscriptItem };

/** Consecutive tool calls become one row, and the end of a turn knows the answer it ends with */
export function toBlocks(items: TranscriptItem[]): Block[] {
  const blocks: Block[] = [];
  let answer = "";
  for (const item of items) {
    const last = blocks[blocks.length - 1];
    if (item.kind === "tool") {
      if (last?.kind === "tools") last.tools.push(item);
      else blocks.push({ kind: "tools", tools: [item] });
    } else if (item.kind === "stats") {
      blocks.push({ kind: "end", stats: item, answer });
      answer = "";
    } else {
      if (item.kind === "agent") answer = item.text;
      blocks.push({ kind: "item", item });
    }
  }
  return blocks;
}

const PAGE = 60;

interface Props {
  session: RemoteSession;
  log: Log | undefined;
  info: Info | null;
  waiting: Waiting[];
  operate: boolean;
  onFailure: (failure: Failure | null) => void;
}

export function Conversation(props: Props) {
  const { session, waiting } = props;
  const t = useT();
  const [details, setDetails] = useState(false);
  return (
    <>
      <TopBar
        title={session.title}
        parent={{ page: "home" }}
        below={
          <>
            <Status session={session} asking={waiting.some((w) => w.kind === "question")} />
            {session.folder && <span className="truncate">{session.folder}</span>}
          </>
        }
      >
        {session.folder && <IconButton Icon={Diff} label={t("remote.changes")} onClick={() => go({ page: "changes", session: session.id })} />}
        <IconButton Icon={Ellipsis} label={t("remote.details")} onClick={() => setDetails(true)} />
      </TopBar>
      <Details {...props} open={details} onClose={() => setDetails(false)} />
      <Body {...props} />
    </>
  );
}

function Body({ session, log, info, waiting, operate, onFailure }: Props) {
  const t = useT();
  const events = log?.events;
  const blocks = useMemo(() => (events ? toBlocks(fromHistory(events).items) : null), [events]);
  const [shown, setShown] = useState(PAGE);
  const scroller = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const working = session.status === "working";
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

  if (!blocks) return <Empty text={t("remote.loading")} />;
  const start = Math.max(0, blocks.length - shown);
  return (
    <div className="flex min-h-0 grow flex-col">
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 48);
        }}
        className="flex min-h-0 grow flex-col gap-4 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-4 select-text"
      >
        {start > 0 ? (
          <button type="button" onClick={() => setShown((n) => n + PAGE)} className="h-11 shrink-0 text-muted-foreground">
            {t("remote.earlier")}
          </button>
        ) : (
          log?.cut && <p className="text-xs text-muted-foreground">{t("remote.cut")}</p>
        )}
        {blocks.length === 0 && <p className="text-muted-foreground">{t("remote.noMessages")}</p>}
        {blocks.slice(start).map((b, i) => {
          const at = start + i;
          if (b.kind === "tools") return <Tools key={at} tools={b.tools} live={working && at === blocks.length - 1} />;
          if (b.kind === "end") return <TurnEnd key={at} stats={b.stats} answer={b.answer} session={session} />;
          return <Item key={at} item={b.item} session={session.id} />;
        })}
        {working && <Working since={info?.started ?? null} />}
      </div>
      <div className="relative">
        {!following && (
          <IconButton
            Icon={ArrowDown}
            label={t("remote.toLatest")}
            onClick={() => setFollowing(true)}
            className="absolute right-4 bottom-3 border bg-popover shadow-lg"
          />
        )}
      </div>
      <Asks session={session} waiting={waiting} operate={operate} onFailure={onFailure} />
      {operate ? (
        <Composer session={session} info={info} onFailure={onFailure} onSent={() => setFollowing(true)} />
      ) : (
        <p className="shrink-0 border-t px-4 pt-3 pb-[calc(var(--home)+0.75rem)] text-xs leading-relaxed text-muted-foreground">{t("remote.viewing")}</p>
      )}
    </div>
  );
}

/** Minutes and seconds */
export const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function Working({ since }: { since: number | null }) {
  const t = useT();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <p className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
      <Spinner className="size-4 text-working" aria-hidden />
      {t("status.working")}
      {since !== null && <span className="tabular-nums">{clock(now - since)}</span>}
    </p>
  );
}

function TurnEnd({ stats, answer, session }: { stats: Stats; answer: string; session: RemoteSession }) {
  const t = useT();
  const { changes } = stats;
  return (
    <div className="-mt-2 flex shrink-0 flex-col gap-1">
      {stats.error && <Line Icon={CircleX} text={stats.error} />}
      <div className="flex min-h-11 items-center gap-4 text-xs text-muted-foreground">
        {answer && <CopyButton text={answer} className="-ml-3.5" />}
        {stats.stats && (
          <span className="flex items-center gap-1.5 tabular-nums">
            <Clock className="size-3.5" aria-hidden />
            {clock(stats.stats.elapsed_ms)}
          </span>
        )}
        {changes && session.folder && (
          <button type="button" onClick={() => go({ page: "changes", session: session.id })} className="flex h-11 items-center gap-2">
            <Diff className="size-3.5" aria-hidden />
            <span className="tabular-nums">{t("remote.fileCount", { count: changes.files })}</span>
            <Plus added={changes.added} removed={changes.removed} />
          </button>
        )}
      </div>
    </div>
  );
}

function Fold({ Icon, label, children }: { Icon: LucideIcon; label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-w-0 shrink-0 flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-9 items-center gap-2 text-left text-xs text-muted-foreground"
      >
        <Icon className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{label}</span>
        <ChevronRight className={open ? "size-4 shrink-0 rotate-90" : "size-4 shrink-0"} aria-hidden />
      </button>
      {open && <div className="flex min-w-0 flex-col gap-3 pt-1 pl-6">{children}</div>}
    </div>
  );
}

function Item({ item, session }: { item: TranscriptItem; session: string }) {
  const t = useT();
  switch (item.kind) {
    case "user":
      return <Said text={item.text} files={item.attachments} session={session} />;
    case "session_received":
      return <Said text={item.text} from={item.sender.title} session={session} />;
    case "agent":
      return <Markdown text={item.text} />;
    case "thought":
      return (
        <Fold Icon={Brain} label={t("remote.thinking")}>
          <p className="text-xs leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">{item.text}</p>
        </Fold>
      );
    case "plan": {
      const done = item.entries.filter((e) => e.status === "completed").length;
      return (
        <Fold Icon={ListChecks} label={`${t("remote.plan")} ${done}/${item.entries.length}`}>
          <ul className="flex flex-col gap-1.5 text-xs">
            {item.entries.map((e, i) => (
              <li key={i} className={e.status === "completed" ? "text-muted-foreground line-through" : ""}>
                {e.content}
              </li>
            ))}
          </ul>
        </Fold>
      );
    }
    case "question":
      return <Line Icon={CircleQuestionMark} text={item.question} />;
    case "subagent":
      return <Line Icon={Users} text={item.title || item.description || ""} />;
    case "notice":
      return <Line Icon={item.level === "error" ? CircleX : InfoIcon} text={item.text} />;
    default:
      return null;
  }
}

function Line({ Icon, text }: { Icon: LucideIcon; text: string }) {
  return (
    <p className="flex shrink-0 gap-2 text-xs text-muted-foreground">
      <Icon className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 break-words whitespace-pre-wrap">{text}</span>
    </p>
  );
}

function Said({ text, from, files = [], session }: { text: string; from?: string; files?: AttachmentPreview[]; session: string }) {
  const images = files.filter((f) => f.kind === "image" && f.ref);
  const others = files.filter((f) => !images.includes(f));
  return (
    <div className="flex max-w-[88%] shrink-0 flex-col items-end gap-2 self-end">
      {images.length > 0 && (
        <div className="flex flex-wrap justify-end gap-2">
          {images.map((f, i) => (
            <Photo key={i} src={`/api/image?session=${encodeURIComponent(session)}&event=${f.ref!.event}&index=${f.ref!.index}`} />
          ))}
        </div>
      )}
      {(text || others.length > 0) && (
        <div className="flex min-w-0 flex-col gap-1.5 rounded-xl bg-muted px-3.5 py-2.5">
          {from && <span className="text-xs text-muted-foreground">{from}</span>}
          {text && <p className="leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>}
          {others.map((f, i) => (
            <span key={i} className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Paperclip className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 break-all">{f.name}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function Photo({ src }: { src: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" aria-label={t("remote.openImage")} onClick={() => setOpen(true)} className="size-28 overflow-hidden rounded-lg border bg-muted">
        <img src={src} alt="" loading="lazy" className="size-full object-cover" />
      </button>
      <Sheet title={t("remote.image")} open={open} onClose={() => setOpen(false)}>
        <img src={src} alt="" className="mx-auto max-h-[70vh] max-w-full object-contain p-4" />
      </Sheet>
    </>
  );
}

function Details({ session, info, open, onClose }: Props & { open: boolean; onClose: () => void }) {
  const t = useT();
  const rows: [string, React.ReactNode][] = [
    [
      t("remote.profile"),
      <span key="p" className="flex items-center gap-2">
        <AgentLogo agent={session.agent} className="size-4" />
        {session.profile}
      </span>,
    ],
    ...(session.folder ? [[t("remote.folder"), session.folder] as [string, string]] : []),
    ...(session.branch ? [[t("remote.branch"), session.branch] as [string, string]] : []),
    ...(info?.used && info.size
      ? [[t("remote.context"), `${tokens(info.used)} / ${tokens(info.size)} (${Math.round((info.used / info.size) * 100)}%)`] as [string, string]]
      : []),
  ];
  return (
    <Sheet title={session.title} open={open} onClose={onClose}>
      <dl className="flex flex-col px-4 py-1">
        {rows.map(([label, value]) => (
          <div key={label} className="flex min-h-11 items-center justify-between gap-6 border-b py-2 last:border-0">
            <dt className="shrink-0 text-muted-foreground">{label}</dt>
            <dd className="min-w-0 text-right break-words tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </Sheet>
  );
}
