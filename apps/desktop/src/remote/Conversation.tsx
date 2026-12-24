import { ArrowDown, Brain, ChevronRight, CircleQuestionMark, CircleX, Info, ListChecks, Paperclip, Users, Wrench } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { useT } from "@/i18n";
import { fromHistory, type ToolCall, type TranscriptItem } from "@/state/transcript";
import { Asks } from "./Asks";
import { Composer } from "./Composer";
import { Empty } from "./RemoteApp";
import type { Log, RemoteSession, Waiting } from "./feed";
import { unsent, type Failure } from "./send";

type Block = { kind: "tools"; tools: ToolCall[] } | { kind: "item"; item: TranscriptItem };

/** Consecutive tool calls become one row to open, so the conversation stays readable on a small screen */
function toBlocks(items: TranscriptItem[]): Block[] {
  const blocks: Block[] = [];
  for (const item of items) {
    const last = blocks[blocks.length - 1];
    if (item.kind === "tool") {
      if (last?.kind === "tools") last.tools.push(item);
      else blocks.push({ kind: "tools", tools: [item] });
    } else if (item.kind !== "stats" || item.error) blocks.push({ kind: "item", item });
  }
  return blocks;
}

const PAGE = 60;

const NOTE_MS = 8000;

export function Conversation({ session, log, waiting, operate }: { session: RemoteSession; log: Log | undefined; waiting: Waiting[]; operate: boolean }) {
  const t = useT();
  const events = log?.events;
  const blocks = useMemo(() => (events ? toBlocks(fromHistory(events).items) : null), [events]);
  const [shown, setShown] = useState(PAGE);
  const scroller = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  }, [blocks, following]);
  // The keyboard, a question or a longer draft takes room from the conversation: its end stays in view
  useEffect(() => {
    const el = scroller.current;
    if (!el || !following) return;
    const watch = new ResizeObserver(() => (el.scrollTop = el.scrollHeight));
    watch.observe(el);
    return () => watch.disconnect();
  }, [following, blocks === null]); // eslint-disable-line react-hooks/exhaustive-deps
  // Kept here, not in the card it is about: a card already answered elsewhere is gone by the time this is read
  const [failure, setFailure] = useState<Failure | null>(() => unsent.get(session.id)?.failure ?? null);
  useEffect(() => {
    if (!failure) return;
    const timer = setTimeout(() => setFailure(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [failure]);

  if (!blocks) return <Empty text={t("remote.connecting")} />;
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
        {blocks.slice(start).map((b, i) => (b.kind === "tools" ? <Tools key={start + i} tools={b.tools} /> : <Item key={start + i} item={b.item} />))}
      </div>
      <div className="relative">
        {!following && (
          <button
            type="button"
            aria-label={t("remote.toLatest")}
            onClick={() => setFollowing(true)}
            className="absolute right-4 bottom-4 grid size-11 place-items-center rounded-lg border bg-popover shadow-lg"
          >
            <ArrowDown className="size-5" aria-hidden />
          </button>
        )}
      </div>
      <Asks session={session} waiting={waiting} operate={operate} onFailure={setFailure} />
      {failure && (
        <p role="alert" className="shrink-0 border-t px-4 py-2 text-xs break-words">
          {t(`remote.${failure.reason}`, { error: failure.message })}
        </p>
      )}
      {operate ? (
        <Composer session={session} onFailure={setFailure} onSent={() => setFollowing(true)} />
      ) : (
        <p className="shrink-0 border-t px-4 pt-3 pb-[calc(var(--home)+0.75rem)] text-xs leading-relaxed text-muted-foreground">{t("remote.viewing")}</p>
      )}
    </div>
  );
}

function Fold({ Icon, label, children }: { Icon: typeof Wrench; label: string; children: React.ReactNode }) {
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

function Tools({ tools }: { tools: ToolCall[] }) {
  const t = useT();
  const label = tools.length === 1 ? tools[0].note || tools[0].title : t("remote.actions", { count: tools.length });
  return (
    <Fold Icon={Wrench} label={label}>
      {tools.map((tool) => {
        const output = tool.stream || tool.result;
        return (
          <div key={tool.id} className="flex min-w-0 flex-col gap-1 text-xs">
            <span className="flex items-start gap-1.5">
              {tool.status === "failed" && <CircleX className="mt-px size-3.5 shrink-0 text-error" aria-label={t("status.error")} />}
              <span className="min-w-0 break-words">{tool.note || tool.title}</span>
            </span>
            {(tool.command || tool.path) && <code className="font-mono break-all text-muted-foreground">{tool.command || tool.path}</code>}
            {output && (
              <pre className="max-h-60 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{output}</pre>
            )}
          </div>
        );
      })}
    </Fold>
  );
}

function Item({ item }: { item: TranscriptItem }) {
  const t = useT();
  switch (item.kind) {
    case "user":
      return <Said text={item.text} files={item.attachments?.length ?? 0} />;
    case "session_received":
      return <Said text={item.text} from={item.sender.title} files={0} />;
    case "agent":
      return <Markdown text={item.text} />;
    case "thought":
      return (
        <Fold Icon={Brain} label={t("remote.thinking")}>
          <p className="text-xs leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">{item.text}</p>
        </Fold>
      );
    case "plan":
      return (
        <Fold Icon={ListChecks} label={t("remote.plan")}>
          <ul className="flex flex-col gap-1 text-xs">
            {item.entries.map((e, i) => (
              <li key={i} className={e.status === "completed" ? "text-muted-foreground line-through" : ""}>
                {e.content}
              </li>
            ))}
          </ul>
        </Fold>
      );
    case "question":
      return <Line Icon={CircleQuestionMark} text={item.question} />;
    case "subagent":
      return <Line Icon={Users} text={item.title || item.description || ""} />;
    case "stats":
      return item.error ? <Line Icon={CircleX} text={item.error} /> : null;
    case "notice":
      return <Line Icon={item.level === "error" ? CircleX : Info} text={item.text} />;
    default:
      return null;
  }
}

function Line({ Icon, text }: { Icon: typeof Wrench; text: string }) {
  return (
    <p className="flex shrink-0 gap-2 text-xs text-muted-foreground">
      <Icon className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 break-words whitespace-pre-wrap">{text}</span>
    </p>
  );
}

function Said({ text, from, files }: { text: string; from?: string; files: number }) {
  const t = useT();
  return (
    <div className="flex shrink-0 flex-col gap-1 rounded-lg bg-muted px-3 py-2">
      {from && <span className="text-xs text-muted-foreground">{from}</span>}
      <p className="break-words whitespace-pre-wrap">{text}</p>
      {files > 0 && (
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Paperclip className="size-3.5" aria-hidden />
          {t("remote.files", { count: files })}
        </span>
      )}
    </div>
  );
}

// Images are not fetched (their server would learn the conversation was opened), and only web links open
const components: Components = {
  a: ({ href, children }) =>
    href && /^https?:/i.test(href) ? (
      <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => <span className="text-muted-foreground">{alt}</span>,
  pre: ({ children }) => <pre className="my-2 overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs [&_code]:bg-transparent [&_code]:p-0">{children}</pre>,
  code: ({ children }) => <code className="rounded-sm bg-muted px-1 font-mono text-[0.9em]">{children}</code>,
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border-b px-2 py-1 text-left font-medium">{children}</th>,
  td: ({ children }) => <td className="min-w-24 border-b px-2 py-1 align-top">{children}</td>,
};

const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="min-w-0 shrink-0 leading-relaxed break-words [&_h1]:text-base [&_h1]:font-medium [&_h2]:text-base [&_h2]:font-medium [&_h3]:font-medium [&_li]:my-1 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-2 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
