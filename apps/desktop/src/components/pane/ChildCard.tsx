// What a session's children look like, whether a subagent of its own agent or a session it delegated to another
// profile: the card in its transcript and the row in the side panel's list. One look for both, so the only visible
// difference is the profile in the chip
import { ArrowLeft, ArrowUpRight, Bot, Square } from "lucide-react";

import { useT } from "@/i18n";
import type { SessionStatus, SubagentState } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ProviderLogo } from "../icons";
import { SubagentStateBadge, SubagentStateIcon, subagentStateLabelKey } from "./subagentStatus";

const FRAME = "overflow-hidden rounded-[10px] border bg-card";

export interface ChildState {
  state: SubagentState;
  stopReason: string | null;
  hasPermission: boolean;
  handedBack: boolean;
}

/** A delegated session's state in a subagent's terms: a finished turn is "done", not "idle" */
export function sessionAsChild(status: SessionStatus): ChildState {
  switch (status) {
    case "starting":
    case "working":
    case "stalled":
      return { state: "running", stopReason: null, hasPermission: false, handedBack: false };
    case "awaiting_permission":
      return { state: "requires_action", stopReason: null, hasPermission: true, handedBack: false };
    case "error":
      return { state: "idle", stopReason: "error", hasPermission: false, handedBack: false };
    default:
      return { state: "idle", stopReason: null, hasPermission: false, handedBack: false };
  }
}

/** The agent (its logo) and what the child runs as: the model for a subagent, "profile · model" for a delegated session */
export function ChildChip({ agent, text }: { agent?: string | null; text: string | null }) {
  if (!text) return null;
  return (
    <span className="flex min-w-0 shrink items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
      {agent && <ProviderLogo agent={agent} className="size-3" />}
      <span className="truncate font-mono">{text}</span>
    </span>
  );
}

export function ChildCard({
  itemIndex,
  title,
  titleNode,
  chip,
  subtitle,
  subtitleNode,
  subtitleActive = false,
  state,
  time,
  openLabel,
  onOpen,
  stopLabel,
  onStop,
}: {
  itemIndex?: number;
  title: string;
  /** The title with the find highlight */
  titleNode?: React.ReactNode;
  chip: { agent?: string | null; text: string | null };
  subtitle?: string | null;
  subtitleNode?: React.ReactNode;
  /** The subtitle says what it is waiting for (colored like work) */
  subtitleActive?: boolean;
  state: ChildState;
  time?: string | null;
  openLabel: string;
  onOpen?: () => void;
  stopLabel: string;
  /** Present while it can be stopped */
  onStop?: () => void;
}) {
  const t = useT();
  return (
    <div data-find-item={itemIndex} className={FRAME}>
      <div className="flex min-w-0 items-center">
        <button
          type="button"
          disabled={!onOpen}
          onClick={onOpen}
          title={onOpen ? openLabel : title}
          aria-label={onOpen ? openLabel : title}
          className="flex min-w-0 grow items-center gap-2 px-2.5 py-2 text-left hover:bg-accent disabled:cursor-default disabled:hover:bg-transparent"
        >
          <Bot className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <div className="flex min-w-0 grow flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate text-xs font-medium text-foreground">{titleNode ?? title}</span>
              <ChildChip agent={chip.agent} text={chip.text} />
            </div>
            {subtitle && <span className={cn("truncate text-xs", subtitleActive ? "text-working" : "text-muted-foreground")}>{subtitleNode ?? subtitle}</span>}
          </div>
          <span className="flex shrink-0 items-center gap-1.5">
            <SubagentStateBadge state={state.state} stopReason={state.stopReason} hasPermission={state.hasPermission} handedBack={state.handedBack} />
            {time && <span className="font-mono text-xs text-muted-foreground tabular">{time}</span>}
            {onOpen && <ArrowUpRight className="size-3.5 text-muted-foreground" aria-hidden />}
          </span>
        </button>
        {onStop && (
          <button
            type="button"
            aria-label={stopLabel}
            title={stopLabel}
            onClick={onStop}
            className="mr-1.5 flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-error hover:bg-accent"
          >
            <Square className="size-2.5 fill-current" aria-hidden />
            {t("subagent.stop")}
          </button>
        )}
      </div>
    </div>
  );
}

/** A child in the side panel's list */
export function ChildRow({
  title,
  chip,
  state,
  onOpen,
  stopLabel,
  onStop,
}: {
  title: string;
  chip: { agent?: string | null; text: string | null };
  state: ChildState;
  onOpen: () => void;
  stopLabel: string;
  onStop?: () => void;
}) {
  const t = useT();
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-md hover:bg-accent">
      <button type="button" onClick={onOpen} className="flex min-w-0 grow items-center gap-2 px-2 py-1.5 text-left text-xs">
        <SubagentStateIcon
          state={state.state}
          stopReason={state.stopReason}
          hasPermission={state.hasPermission}
          handedBack={state.handedBack}
          className="size-3.5"
        />
        <span className="min-w-0 grow truncate text-foreground">{title}</span>
        <ChildChip agent={chip.agent} text={chip.text} />
        <span className="shrink-0 text-[11px] text-muted-foreground">
          {t(subagentStateLabelKey(state.state, state.stopReason, state.hasPermission, state.handedBack))}
        </span>
      </button>
      {onStop && (
        <button
          type="button"
          aria-label={stopLabel}
          title={stopLabel}
          onClick={onStop}
          className="mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-error hover:bg-background/60"
        >
          <Square className="size-2.5 fill-current" aria-hidden />
        </button>
      )}
    </div>
  );
}

/** The top of a child opened in the side panel: back to the list, its title, chip and state, and Stop while it runs */
export function ChildHeader({
  title,
  chip,
  subtitle,
  state,
  onBack,
  stopLabel,
  onStop,
}: {
  title: string;
  chip: { agent?: string | null; text: string | null };
  subtitle?: string | null;
  state: ChildState;
  onBack: () => void;
  stopLabel: string;
  onStop?: () => void;
}) {
  const t = useT();
  return (
    <div className="flex shrink-0 flex-col gap-1 border-b px-2 py-1.5">
      <div className="flex min-w-0 items-center gap-1.5 text-xs">
        <button
          type="button"
          aria-label={t("side.backToList")}
          title={t("side.backToList")}
          onClick={onBack}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft className="size-3.5" aria-hidden />
        </button>
        <span className="min-w-0 truncate font-medium text-foreground" title={title}>
          {title}
        </span>
        <ChildChip agent={chip.agent} text={chip.text} />
        <span className="grow" />
        <SubagentStateBadge state={state.state} stopReason={state.stopReason} hasPermission={state.hasPermission} handedBack={state.handedBack} />
        {onStop && (
          <button
            type="button"
            aria-label={stopLabel}
            title={stopLabel}
            onClick={onStop}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-error hover:bg-accent"
          >
            <Square className="size-2.5 fill-current" aria-hidden />
          </button>
        )}
      </div>
      {subtitle && <p className="m-0 line-clamp-2 px-1 text-xs text-muted-foreground">{subtitle}</p>}
    </div>
  );
}
