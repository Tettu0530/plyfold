// The failed checks and the comments of a session's PR, to pick from for the agent. What is picked goes into the
// session's message box, where the person edits and sends it; nothing is sent from here, and nothing goes to GitHub.
// Comments are shown as plain text: they are other people's, and hidden markup in them should be seen
import { ChevronRight, CircleX, ExternalLink, MessageSquarePlus, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { feedbackPrompt, placeOf } from "@/lib/prPrompt";
import type { CheckLog, FailedCheck, PrFeedback as Feedback, PrRemark, PrThread, PullRequest } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Spinner } from "../icons";
import { quoteInto } from "./FileAsk";

/** Of a long conversation, the latest are shown first */
const LATEST = 5;
const ICON_BUTTON = "flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground";

type Log = CheckLog | { error: string } | "reading";

const checkKey = (c: FailedCheck) => `check:${c.name}:${c.url ?? ""}`;
const threadKey = (thread: PrThread) => `thread:${thread.id}`;
const remarkKey = (r: PrRemark) => `remark:${r.id}`;

export function PrFeedback({ id, pr }: { id: string; pr: PullRequest }) {
  const t = useT();
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(true);
  const [asked, setAsked] = useState(0);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  // By check and commit: a check that ran again has another log
  const [logs, setLogs] = useState<Record<string, Log>>({});
  const [allTalk, setAllTalk] = useState(false);
  const [inserting, setInserting] = useState(false);

  const lastReview = pr.last_review?.at;
  useEffect(() => {
    let live = true;
    setReading(true);
    void api
      .prFeedback(id, pr.url)
      .then(
        (next) => {
          if (!live) return;
          setFeedback(next);
          setError(null);
        },
        (problem) => live && setError(String(problem)),
      )
      .finally(() => live && setReading(false));
    return () => {
      live = false;
    };
  }, [id, pr.url, pr.head, lastReview, asked]);

  const logKey = (check: FailedCheck) => `${check.job}:${pr.head ?? ""}`;
  /** The log of a check, read once. Undefined for a check of another service, or when it could not be read */
  async function readLog(check: FailedCheck): Promise<CheckLog | undefined> {
    if (!check.job) return undefined;
    const key = logKey(check);
    const known = logs[key];
    if (typeof known === "object" && !("error" in known)) return known;
    setLogs((all) => ({ ...all, [key]: "reading" }));
    try {
      const log = await api.checkLog(id, pr.url, check.job);
      setLogs((all) => ({ ...all, [key]: log }));
      return log;
    } catch (problem) {
      setLogs((all) => ({ ...all, [key]: { error: String(problem) } }));
      return undefined;
    }
  }

  const flipped = (set: ReadonlySet<string>, key: string) => {
    const next = new Set(set);
    if (!next.delete(key)) next.add(key);
    return next;
  };

  const threads = feedback?.threads ?? [];
  const conversation = feedback?.conversation ?? [];
  const chosen = {
    checks: pr.failing.filter((c) => picked.has(checkKey(c))),
    threads: threads.filter((thread) => picked.has(threadKey(thread))),
    remarks: conversation.filter((r) => picked.has(remarkKey(r))),
  };
  const count = chosen.checks.length + chosen.threads.length + chosen.remarks.length;

  async function insert() {
    setInserting(true);
    try {
      const checks = await Promise.all(chosen.checks.map(async (check) => ({ check, log: await readLog(check) })));
      quoteInto(id, feedbackPrompt(t, pr, { ...chosen, checks }));
      setPicked(new Set());
    } finally {
      setInserting(false);
    }
  }

  const row = (key: string, name: string, head: ReactNode, body: ReactNode, url: string | null, onOpen?: () => void) => (
    <Row
      key={key}
      name={name}
      head={head}
      url={url}
      picked={picked.has(key)}
      open={open.has(key)}
      onPick={() => setPicked((set) => flipped(set, key))}
      onOpen={() => {
        if (!open.has(key)) onOpen?.();
        setOpen((set) => flipped(set, key));
      }}
    >
      {body}
    </Row>
  );
  const threadRow = (thread: PrThread) => {
    const [first] = thread.comments;
    const place = placeOf(thread);
    return row(
      threadKey(thread),
      place,
      <>
        <span className="max-w-[45%] shrink-0 truncate font-mono" title={place}>
          {place.slice(place.lastIndexOf("/") + 1)}
        </span>
        <span className="min-w-0 grow truncate text-muted-foreground">{first.text}</span>
        {thread.outdated && <span className="shrink-0 text-muted-foreground">{t("pane.prOutdated")}</span>}
      </>,
      <>
        <p className="font-mono break-all text-muted-foreground">{place}</p>
        {thread.comments.map((r) => (
          <Said key={r.id} remark={r} />
        ))}
      </>,
      first.url,
    );
  };
  const unresolved = threads.filter((thread) => !thread.resolved);
  const resolved = threads.filter((thread) => thread.resolved);
  const talk = allTalk ? conversation : conversation.slice(-LATEST);
  const nothing = !!feedback && pr.failing.length + threads.length + conversation.length === 0;

  return (
    <section aria-labelledby={`pr-feedback-${id}`} className="flex flex-col gap-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <h3 id={`pr-feedback-${id}`} className="text-sm">
          {t("pane.prFeedback")}
        </h3>
        <button
          type="button"
          className={ICON_BUTTON}
          aria-label={t("pane.gitRefresh")}
          title={t("pane.gitRefresh")}
          disabled={reading}
          onClick={() => setAsked((n) => n + 1)}
        >
          {reading ? <Spinner className="size-3.5" aria-hidden /> : <RefreshCw className="size-3.5" aria-hidden />}
        </button>
      </div>

      <ul className="flex flex-col gap-0.5">
        {pr.failing.map((check) =>
          row(
            checkKey(check),
            check.name,
            <>
              <CircleX className="size-3.5 shrink-0 text-error" aria-hidden />
              <span className="min-w-0 grow truncate">{check.name}</span>
            </>,
            check.job ? <LogView log={logs[logKey(check)] ?? "reading"} /> : null,
            check.url,
            () => void readLog(check),
          ),
        )}
        {unresolved.map(threadRow)}
      </ul>

      {conversation.length > 0 && (
        <div className="flex flex-col gap-1">
          <h4 className="text-muted-foreground">{t("pane.prConversation")}</h4>
          {talk.length < conversation.length && (
            <button type="button" className="self-start rounded-md px-1 py-0.5 text-muted-foreground hover:bg-accent" onClick={() => setAllTalk(true)}>
              {t("pane.prEarlier", { count: conversation.length - talk.length })}
            </button>
          )}
          <ul className="flex flex-col gap-0.5">
            {talk.map((r) =>
              row(
                remarkKey(r),
                r.author,
                <>
                  <span className="max-w-[45%] shrink-0 truncate">{r.author}</span>
                  <span className="min-w-0 grow truncate text-muted-foreground">{r.text}</span>
                </>,
                <Said remark={r} />,
                r.url,
              ),
            )}
          </ul>
        </div>
      )}

      {resolved.length > 0 && (
        <details>
          <summary className="cursor-pointer rounded-md px-1 py-0.5 text-muted-foreground hover:bg-accent">
            {t("pane.prResolved", { count: resolved.length })}
          </summary>
          <ul className="flex flex-col gap-0.5 pt-1">{resolved.map(threadRow)}</ul>
        </details>
      )}

      {nothing && <p className="text-muted-foreground">{t("pane.prNothing")}</p>}
      {feedback?.more && <p className="text-muted-foreground">{t("pane.prMore")}</p>}
      {error && (
        <p role="status" className="break-words whitespace-pre-wrap text-error select-text">
          {t("pane.prCommentsFailed", { error })}
        </p>
      )}
      {!nothing && (
        <button
          type="button"
          className="inline-flex min-h-8 items-center gap-2 self-start rounded-lg border border-input px-3 hover:bg-accent disabled:opacity-40"
          title={t("pane.prInsertHint")}
          disabled={count === 0 || inserting}
          onClick={() => void insert()}
        >
          {inserting ? <Spinner className="size-3.5" aria-hidden /> : <MessageSquarePlus className="size-3.5" aria-hidden />}
          {t("pane.prInsert")}
          {count > 0 && <span className="font-mono tabular">{count}</span>}
        </button>
      )}
    </section>
  );
}

/** One thing to pick: a checkbox, a line that unfolds the rest, and its page on the web */
function Row({
  name,
  head,
  url,
  picked,
  open,
  onPick,
  onOpen,
  children,
}: {
  name: string;
  head: ReactNode;
  url: string | null;
  picked: boolean;
  open: boolean;
  onPick: () => void;
  onOpen: () => void;
  /** Null: there is nothing to unfold */
  children: ReactNode;
}) {
  const t = useT();
  return (
    <li className="flex flex-col">
      <div className="flex items-center gap-2 rounded-md px-1 hover:bg-accent">
        <input type="checkbox" className="size-3.5 shrink-0" aria-label={t("pane.prSelect", { name })} checked={picked} onChange={onPick} />
        {children === null ? (
          <span className="flex min-w-0 grow items-center gap-2 py-1">
            <span className="size-3.5 shrink-0" aria-hidden />
            {head}
          </span>
        ) : (
          <button type="button" className="flex min-w-0 grow items-center gap-2 py-1 text-left" aria-expanded={open} onClick={onOpen}>
            <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")} aria-hidden />
            {head}
          </button>
        )}
        {url && (
          <button
            type="button"
            className={ICON_BUTTON}
            aria-label={t("pane.prOpenPage", { name })}
            title={t("pane.prOpenPage", { name })}
            onClick={() => void api.openUrl(url)}
          >
            <ExternalLink className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
      {open && children !== null && <div className="flex flex-col gap-2 py-1 pr-1 pl-11">{children}</div>}
    </li>
  );
}

const VERDICT = { APPROVED: "pane.gitReviewApproved", CHANGES_REQUESTED: "pane.gitReviewChanges" } as const;

function Said({ remark }: { remark: PrRemark }) {
  const t = useT();
  const verdict = VERDICT[remark.review as keyof typeof VERDICT];
  return (
    <div className="flex flex-col gap-0.5">
      <p className="flex flex-wrap gap-x-2 text-muted-foreground">
        <span className="text-foreground">{remark.author}</span>
        {verdict && <span>{t(verdict)}</span>}
      </p>
      <p className="max-h-64 overflow-y-auto wrap-anywhere whitespace-pre-wrap select-text">{remark.text}</p>
      {remark.cut && <p className="text-muted-foreground">{t("pane.prCut")}</p>}
    </div>
  );
}

function LogView({ log }: { log: Log }) {
  const t = useT();
  const text = useRef<HTMLPreElement>(null);
  // The end is what says why it failed
  useEffect(() => {
    if (text.current) text.current.scrollTop = text.current.scrollHeight;
  }, [log]);
  if (log === "reading") return <p className="text-muted-foreground">{t("pane.gitLoading")}</p>;
  if ("error" in log) return <p className="wrap-anywhere whitespace-pre-wrap text-error select-text">{t("pane.prLogFailed", { error: log.error })}</p>;
  return (
    <>
      <p className="text-muted-foreground">{log.step ? t("pane.prLogStep", { step: log.step }) : t("pane.prLog")}</p>
      {log.text ? (
        <pre ref={text} className="max-h-64 overflow-auto font-mono select-text">
          {log.text}
        </pre>
      ) : (
        <p className="text-muted-foreground">{t("pane.prLogEmpty")}</p>
      )}
    </>
  );
}
