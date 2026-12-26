import { type MessageKey, useT } from "@/i18n";
import { useEffect, useState } from "react";
import type { ContextBreakdown, SessionDetails } from "@/lib/types";
import { api } from "@/lib/api";
import { ListTree, Minimize2, NotebookPen } from "lucide-react";
import { cn } from "@/lib/utils";
import { money, tokens } from "@/lib/format";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "../icons";
import { ContextRing } from "./composerParts";

/** Names of the rows a context plugin marks with a known id */
const CONTEXT_ROW_LABELS: Record<string, MessageKey> = {
  system_prompt: "composer.ctxSystemPrompt",
  system_tools: "composer.ctxSystemTools",
  mcp_tools: "composer.ctxMcpTools",
  mcp_instructions: "composer.ctxMcpInstructions",
  custom_agents: "composer.ctxCustomAgents",
  memory_files: "composer.ctxMemoryFiles",
  skills: "composer.ctxSkills",
  messages: "composer.ctxMessages",
  free_space: "composer.ctxFreeSpace",
  autocompact_buffer: "composer.ctxAutocompactBuffer",
  compact_buffer: "composer.ctxCompactBuffer",
};

/**
 * What fills the context window, read by a plugin when asked (the agent answers in a turn kept out of the transcript).
 * Shown only when a plugin reads this session's agent
 */
function ContextBreakdownView({ session, size, disabled }: { session: string; size: number; disabled?: boolean }) {
  const t = useT();
  const [available, setAvailable] = useState(false);
  const [state, setState] = useState<{ loading?: boolean; data?: ContextBreakdown; error?: string }>({});
  useEffect(() => {
    let alive = true;
    api
      .hasContextBreakdown(session)
      .then((v) => alive && setAvailable(v))
      .catch(() => alive && setAvailable(false));
    return () => {
      alive = false;
    };
  }, [session]);
  if (!available) return null;
  const load = () => {
    setState({ loading: true });
    api
      .contextBreakdown(session)
      .then((data) => setState(data ? { data } : {}))
      .catch((e: unknown) => setState({ error: String(e) }));
  };
  const data = state.data;
  if (!data) {
    return (
      <div className="flex flex-col gap-1.5">
        <button
          type="button"
          disabled={disabled || state.loading}
          onClick={load}
          className="flex items-center justify-center gap-1.5 rounded-md border border-input px-2 py-1.5 hover:bg-accent disabled:opacity-40"
        >
          {state.loading ? <Spinner className="size-3.5" aria-hidden /> : <ListTree className="size-3.5" aria-hidden />}
          {state.loading ? t("composer.contextBreakdownLoading") : t("composer.contextBreakdown")}
        </button>
        {state.error && <p className="text-error">{t("composer.contextBreakdownFailed", { error: state.error })}</p>}
      </div>
    );
  }
  const whole = data.size ?? size;
  const order = { used: 0, buffer: 1, free: 2 } as const;
  const rows = [...data.rows].sort((a, b) => order[a.kind] - order[b.kind] || (a.kind === "used" ? b.tokens - a.tokens : 0));
  return (
    <ul className="flex flex-col gap-1 border-t pt-2">
      {rows.map((r, i) => {
        const label = r.id && CONTEXT_ROW_LABELS[r.id] ? t(CONTEXT_ROW_LABELS[r.id]) : r.name;
        const pct = whole > 0 ? Math.min(100, (r.tokens / whole) * 100) : 0;
        return (
          <li key={`${r.name}-${i}`} className="grid grid-cols-[1fr_3rem_auto] items-center gap-2">
            <span className={cn("truncate", r.kind !== "used" && "text-muted-foreground")} title={label}>
              {label}
            </span>
            <span className="block h-1 overflow-hidden rounded-sm bg-muted">
              <span className={cn("block h-full", r.kind === "used" ? "bg-foreground" : "bg-muted-foreground/50")} style={{ width: `${pct}%` }} />
            </span>
            <span className="text-right font-mono tabular">{tokens(r.tokens)}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** How full the context window is, as a ring that closes */
/** Context usage. Click to show the breakdown */
export function ContextMeter({
  info,
  pct,
  session,
  onCompact,
  onHandoff,
  compactDisabled,
}: {
  info: SessionDetails;
  pct: number;
  session?: string;
  onCompact?: () => void;
  onHandoff?: () => void;
  compactDisabled?: boolean;
}) {
  const t = useT();
  const total = info.total;
  const rows: [string, string][] = [
    [t("composer.inputTotal"), tokens(total.input + total.cached_read + total.cached_write)],
    [t("composer.cachedPart"), tokens(total.cached_read + total.cached_write)],
    [t("composer.outputTotal"), tokens(total.output)],
    [t("composer.costTotal"), info.cost ? money(info.cost.amount, info.cost.currency) : "—"],
  ];
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`${t("composer.contextDetails")} ${pct}%`}
          title={t("composer.contextUsage")}
          className="hidden h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 font-mono @[9rem]:flex text-xs text-muted-foreground tabular hover:bg-accent hover:text-foreground data-[state=open]:bg-accent"
        >
          <ContextRing pct={pct} />
          <span className="hidden @[18rem]:inline">{pct}%</span>
        </button>
      </PopoverTrigger>
      <PopoverContent inset="normal" side="top" align="end" className={cn("z-[58] flex w-64 flex-col gap-2 text-xs")}>
        <div className="flex items-baseline justify-between">
          <span className="font-medium">{t("composer.context")}</span>
          <span className="font-mono tabular">
            {tokens(info.context_used ?? 0)} / {tokens(info.context_size ?? 0)}
          </span>
        </div>
        <span className="block h-1.5 overflow-hidden rounded-full bg-muted">
          <span className="block h-full bg-foreground" style={{ width: `${pct}%` }} />
        </span>
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 font-mono tabular">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="font-sans text-muted-foreground">{k}</dt>
              <dd className="text-right">{v}</dd>
            </div>
          ))}
        </dl>
        {session && <ContextBreakdownView session={session} size={info.context_size ?? 0} disabled={compactDisabled} />}
        {info.reported_model && (
          <p className="text-muted-foreground">
            {t("composer.reportedModel")} <span className="font-mono text-foreground">{info.reported_model}</span>
          </p>
        )}
        {onCompact && (
          <button
            type="button"
            disabled={compactDisabled}
            onClick={onCompact}
            className="flex items-center justify-center gap-1.5 rounded-md border border-input px-2 py-1.5 hover:bg-accent disabled:opacity-40"
          >
            <Minimize2 className="size-3.5" aria-hidden />
            {t("composer.compactContext")}
          </button>
        )}
        {onHandoff && (
          <button
            type="button"
            disabled={compactDisabled}
            onClick={onHandoff}
            className="flex items-center justify-center gap-1.5 rounded-md border border-input px-2 py-1.5 hover:bg-accent disabled:opacity-40"
          >
            <NotebookPen className="size-3.5" aria-hidden />
            {t("composer.handoffReset")}
          </button>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function contextShare(info: SessionDetails | null): number | null {
  return info?.context_used != null && info.context_size ? Math.round((info.context_used / info.context_size) * 100) : null;
}
