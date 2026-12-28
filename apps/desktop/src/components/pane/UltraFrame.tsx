// What every state of an Ultra Workflow's tab is built from. The main column holds what matters now: what waits for the
// person, the goal, what came of it, and the plan. The side column holds the rest: the limits, usage and records, or the
// conversation of whatever is selected
import { useLayoutEffect, useRef, useState } from "react";
import { PanelRight, PanelRightClose, Workflow } from "lucide-react";

import { useT } from "@/i18n";
import type { WorkflowRecord, UltraFile } from "@/lib/types";
import { AttachedNames } from "./Attachments";
import { tokens } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { ColumnResizer, NARROW_PX, useWidth } from "./columnLayout";
import { useSideColumnWidth } from "./sideColumn";
import { ProfileChip } from "./WorkflowPlan";
import { ACCESS_LABEL, CommandList, Elapsed } from "./workflowParts";

/** The main column's content and what stays below it: the same edges, in the middle of a wide pane. Four tasks fit side by side */
export const ULTRA_COLUMN = "mx-auto w-full max-w-[58rem] px-4";

export function useUltraLayout() {
  const pane = useRef<HTMLElement>(null);
  const narrow = useWidth(pane) < NARROW_PX;
  const [column, setColumn, resetColumn] = useSideColumnWidth(pane, "plyfold.ultraColumnWidth");
  return { pane, narrow, column, setColumn, resetColumn };
}

/** The tab: a header, the main column, and the side column beside it, or over it in a narrow pane */
export function UltraFrame({
  index,
  layout,
  title,
  status,
  side,
  onToggleSide,
  footer,
  children,
  busy,
}: {
  index: number;
  layout: ReturnType<typeof useUltraLayout>;
  title: string;
  /** The header's right end */
  status?: React.ReactNode;
  /** The side column's content while it is open */
  side: React.ReactNode;
  /** Absent where the side column cannot be closed */
  onToggleSide?: () => void;
  /** Stays below the main column as it scrolls */
  footer?: React.ReactNode;
  children: React.ReactNode;
  busy?: boolean;
}) {
  const t = useT();
  const { pane, narrow, column, setColumn, resetColumn } = layout;
  const open = !!side;
  const label = t(open ? "side.closePanel" : "side.openPanel");
  return (
    <section
      ref={pane}
      aria-label={title}
      aria-busy={busy}
      onMouseDown={() => useStore.getState().focusPane(index)}
      className="@container flex min-h-0 min-w-0 flex-col"
    >
      <div className="flex h-11 shrink-0 items-center gap-3 border-b px-4 text-xs">
        <Workflow className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <h2 className="m-0 min-w-0 grow truncate text-sm font-medium text-foreground" title={title}>
          {title}
        </h2>
        {status}
        {onToggleSide && (
          <button
            type="button"
            aria-pressed={open}
            aria-label={label}
            title={label}
            onClick={onToggleSide}
            className={cn(
              "flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-foreground",
              open ? "bg-accent text-foreground" : "text-muted-foreground",
            )}
          >
            {open ? <PanelRightClose className="size-3.5" aria-hidden /> : <PanelRight className="size-3.5" aria-hidden />}
          </button>
        )}
      </div>
      <div className="flex min-h-0 grow">
        {!(narrow && open) && (
          <div className="flex min-w-0 grow flex-col">
            <div className="min-h-0 grow overflow-auto">{children}</div>
            {footer}
          </div>
        )}
        {open && (
          <div
            data-drop-scope
            className={cn("relative flex flex-col", narrow ? "min-w-0 grow" : "shrink-0 border-l")}
            style={narrow ? undefined : { width: column }}
          >
            {!narrow && <ColumnResizer width={column} onChange={setColumn} onReset={resetColumn} edge="left" />}
            {side}
          </div>
        )}
      </div>
    </section>
  );
}

/** What was asked for (the goal, or what the person added): whole while it is being allowed, else its first lines until pressed */
export function Asked({ label, text, files = [], whole = false }: { label: string; text: string; files?: readonly UltraFile[]; whole?: boolean }) {
  const t = useT();
  const body = useRef<HTMLParagraphElement>(null);
  const width = useWidth(body);
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  const clamped = !whole && !open;
  useLayoutEffect(() => {
    const el = body.current;
    if (el && clamped) setCut(el.scrollHeight > el.clientHeight + 1);
  }, [clamped, width, text]);
  return (
    <div className="flex flex-col items-start gap-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      {text && (
        <p ref={body} className={cn("m-0 w-full text-sm whitespace-pre-wrap wrap-anywhere text-foreground", clamped && "line-clamp-2")}>
          {text}
        </p>
      )}
      {!whole && cut && (
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="rounded-md text-muted-foreground hover:text-foreground">
          {t(open ? "subagent.ultraShowLess" : "subagent.ultraShowAll")}
        </button>
      )}
      {files.length > 0 && (
        <div className="max-w-full pt-1">
          <AttachedNames names={files.map((f) => f.name)} />
        </div>
      )}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline gap-3">
      <dt className="w-28 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 wrap-anywhere text-foreground">{children}</dd>
    </div>
  );
}

/** The limits, and how much of them is used once it runs */
export function UltraFacts({ workflow }: { workflow: WorkflowRecord }) {
  const t = useT();
  const profiles = useStore((s) => s.profiles);
  const g = workflow.governance;
  const asked = workflow.status === "pending";
  const ultra = workflow.ultra!;
  // The limits count from the last time the person carried it on
  const last = ultra.follow_ups?.at(-1);
  const starts = workflow.agents.flatMap((a) => (a.started_at === null ? [] : [a.started_at]));
  const since = last?.at ?? (starts.length ? Math.min(...starts) : null);
  const sessions = Math.max(0, workflow.agents.filter((a) => a.session !== ultra.orchestrator).length - (last?.sessions_before ?? 0));
  const used = tokens(Math.max(0, workflow.tokens - (last?.tokens_before ?? 0)));
  const allowed = g.profiles.map((name) => profiles.find((p) => p.name === name)?.label || name);
  const budget = g.budget_tokens === null ? null : tokens(g.budget_tokens);
  const number = "font-mono tabular";
  return (
    <dl className="m-0 flex flex-col gap-2 text-xs">
      <Fact label={t("subagent.wfOrchestratorRow")}>
        <ProfileChip profile={ultra.orchestrator_profile} bare />
      </Fact>
      {!asked && <Fact label={t("subagent.wfAccess")}>{t(ACCESS_LABEL[g.access])}</Fact>}
      {since !== null && (
        <Fact label={t("subagent.ultraFactTime")}>
          <Elapsed start={since} end={workflow.status === "running" ? null : (workflow.finished_at ?? since)} className={number} />
        </Fact>
      )}
      <Fact label={t("subagent.ultraFactSessions")}>
        <span className={number}>{asked ? g.max_sessions : `${sessions} / ${g.max_sessions}`}</span>
      </Fact>
      <Fact label={t("subagent.ultraFactAtOnce")}>
        <span className={number}>{workflow.concurrency}</span>
      </Fact>
      <Fact label={t("subagent.ultraFactTokens")}>
        {asked ? (
          budget === null ? (
            t("subagent.ultraNoBudget")
          ) : (
            <span className={number}>{budget}</span>
          )
        ) : (
          <span className={number}>{budget === null ? used : `${used} / ${budget}`}</span>
        )}
      </Fact>
      <Fact label={t("subagent.wfProfiles")}>{allowed.length ? allowed.join(", ") : t("subagent.ultraAllProfiles")}</Fact>
    </dl>
  );
}

/** Beside a request: what happens once it is allowed, and the limits it is held to */
function RequestFacts({ workflow }: { workflow: WorkflowRecord }) {
  const t = useT();
  return (
    <div className="flex min-h-0 flex-col gap-4 overflow-y-auto text-xs">
      <p className="m-0 text-muted-foreground">{t("subagent.wfUltraAsk")}</p>
      <UltraFacts workflow={workflow} />
    </div>
  );
}

export function RequestSide({ workflow }: { workflow: WorkflowRecord }) {
  return (
    <div className="flex min-h-0 grow flex-col px-3 py-4">
      <RequestFacts workflow={workflow} />
    </div>
  );
}

/** What is asked for, then the choice (`children`). The limits join it where there is no room beside it */
export function RequestBody({ workflow, narrow, children }: { workflow: WorkflowRecord; narrow: boolean; children: React.ReactNode }) {
  const t = useT();
  return (
    <div className="px-4 py-6">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-5 text-xs" role="group" aria-label={t("subagent.wfRequested")}>
        <Asked label={t("subagent.wfGoal")} text={workflow.ultra!.goal} files={workflow.ultra!.files} whole />
        {narrow && <RequestFacts workflow={workflow} />}
        <CommandList workflow={workflow} wrap />
        {children}
      </div>
    </div>
  );
}
