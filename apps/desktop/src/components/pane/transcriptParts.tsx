// The parts of a conversation that need no store: the phone's page (src/remote) draws them too
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  Clock,
  CloudDownload,
  CloudUpload,
  Coins,
  FileDiff,
  Gauge,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Info,
  ListChecks,
  TriangleAlert,
} from "lucide-react";
import { createContext, useContext, useId, useLayoutEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import { seconds, tokens } from "@/lib/format";
import type { TurnStats } from "@/lib/types";
import { cn } from "@/lib/utils";
import { INTERRUPTED, type TranscriptItem, type TurnChanges } from "@/state/transcript";
import { fullTime, hhmm } from "./TranscriptTime";
import { useNow } from "./useNow";

export function Stat({ icon: Icon, children, title, className }: { icon: typeof Gauge; children: React.ReactNode; title: string; className?: string }) {
  return (
    <span title={title} className={cn("flex shrink-0 items-center gap-[3px] whitespace-nowrap", className)}>
      <Icon className="size-3 shrink-0" aria-hidden />
      {children}
    </span>
  );
}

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
export function Notice({ item }: { item: Extract<TranscriptItem, { kind: "notice" }> }) {
  const { Icon, className } = NOTICE_STYLE[item.level ?? "info"];
  return (
    <p className={cn("m-0 flex gap-2 text-xs whitespace-pre-wrap", className)}>
      <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span className={item.level && item.level !== "info" ? "text-foreground" : undefined}>{item.text}</span>
    </p>
  );
}

/** Where the agent started over with an empty context, with the note it was given. `onEarlier` loads what came before */
export function ContextReset({ note, onEarlier }: { note: string | null; onEarlier?: () => Promise<void> }) {
  const t = useT();
  const [loading, setLoading] = useState(false);
  return (
    <div className="flex flex-col gap-2 text-xs text-muted-foreground">
      <div className="flex items-center gap-3">
        <span className="h-px grow bg-border" />
        <span>{t("pane.contextReset")}</span>
        {onEarlier && (
          <button
            type="button"
            disabled={loading}
            onClick={() => {
              setLoading(true);
              void onEarlier().finally(() => setLoading(false));
            }}
            className="rounded-md px-1.5 py-0.5 text-foreground hover:bg-accent disabled:opacity-40"
          >
            {t("pane.showEarlier")}
          </button>
        )}
        <span className="h-px grow bg-border" />
      </div>
      {note && (
        <details>
          <summary className="w-fit cursor-pointer rounded-md hover:text-foreground">{t("pane.handoffCarried")}</summary>
          <p className="m-0 mt-1.5 text-[13px] wrap-anywhere whitespace-pre-wrap">{note}</p>
        </details>
      )}
    </div>
  );
}

export const TurnChangesContext = createContext<((changes: TurnChanges) => void) | null>(null);

/** The time taken so far, counted from the start of the turn and updated every tenth of a second */
export function LiveElapsed({ startedAt, elapsedMs, title }: { startedAt: number; elapsedMs: number; title: string }) {
  const now = useNow(true, startedAt);
  return (
    <Stat icon={Clock} title={title}>
      {seconds(Math.max(elapsedMs, now - startedAt))}
    </Stat>
  );
}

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
  if (error) return <p className="text-xs text-error">{error}</p>;
  const changed = changes && openChanges && (
    <button
      type="button"
      onClick={() => openChanges(changes)}
      title={t("transcript.openTurnChanges")}
      aria-label={t("transcript.openTurnChanges")}
      // An action like the buttons beside it: shown on hover or focus, as they are
      className="flex h-6 items-center gap-1.5 rounded-md px-1.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 pointer-coarse:h-9 pointer-coarse:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 motion-reduce:transition-none"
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
            <time dateTime={new Date(endedAt).toISOString()} title={fullTime(endedAt)} className="whitespace-nowrap">
              {hhmm(endedAt)}
            </time>
          ) : null}
          {actions}
          {changed}
        </div>
      )}
      <div className="ml-auto flex w-max max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1 empty:hidden">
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

/** What the agent thought, folded. `children`: the text, drawn only once open */
export function ThoughtFold({ defaultOpen = false, children }: { defaultOpen?: boolean; children: React.ReactNode }) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 text-xs text-muted-foreground pointer-coarse:min-h-8 hover:text-foreground"
      >
        <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} aria-hidden />
        {t("transcript.thought")}
      </button>
      {/* Thinking is written in Markdown like answers (lists, emphasis, code); shown small and muted, headings
          included, so it stays a side note */}
      {open && (
        <div className="mt-1 border-l pl-3 text-xs leading-relaxed text-muted-foreground [&_:is(h3,h4,h5,h6)]:text-xs [&_:is(h3,h4,h5,h6)]:text-foreground/80">
          {children}
        </div>
      )}
    </div>
  );
}

export function PlanCard({ entries }: { entries: Extract<TranscriptItem, { kind: "plan" }>["entries"] }) {
  const t = useT();
  return (
    <div className="rounded-[10px] border bg-card px-3 py-2">
      <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
        <ListChecks className="size-3.5" aria-hidden />
        {t("transcript.plan")}
      </div>
      {entries.map((e, k) => (
        <div key={k} className={cn("text-xs leading-6", e.status === "completed" && "text-muted-foreground line-through")}>
          {e.content}
        </div>
      ))}
    </div>
  );
}

const PROMPT_PREVIEW_LINES = 16;

/** What was written to the agent. A long one is folded; `revealing` holds it open (a find match is in it) */
export function PromptBubble({
  lang,
  expanded,
  setExpanded,
  revealing = false,
  children,
}: {
  lang?: string;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
  revealing?: boolean;
  children: React.ReactNode;
}) {
  const t = useT();
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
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
  }, []);
  return (
    <div className="min-w-0 rounded-[10px] bg-muted px-3 py-1.5">
      {long && !revealing && (
        <button
          type="button"
          aria-controls={id}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="mb-1 flex items-center gap-1 rounded-md py-0.5 text-xs text-muted-foreground pointer-coarse:min-h-8 hover:text-foreground"
        >
          {expanded ? <ChevronUp className="size-3.5" aria-hidden /> : <ChevronDown className="size-3.5" aria-hidden />}
          {t(expanded ? "transcript.foldPrompt" : "transcript.expandPrompt")}
        </button>
      )}
      <div
        id={id}
        lang={lang}
        className="overflow-hidden leading-relaxed has-[[data-mention],[data-session-mention]]:leading-[24px] whitespace-pre-wrap [overflow-wrap:anywhere] select-text"
        style={expanded || revealing ? undefined : { maxHeight: `${PROMPT_PREVIEW_LINES}lh` }}
      >
        <div ref={content}>{children}</div>
      </div>
    </div>
  );
}

export function ToBottomButton({ unseen, label, title, onClick }: { unseen: boolean; label: string; title: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      onClick={onClick}
      className="relative flex size-8 items-center justify-center rounded-full border bg-card text-muted-foreground shadow-[0_4px_12px_var(--shadow-color)] hover:bg-accent hover:text-foreground"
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
