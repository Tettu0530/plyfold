// Shared subagent state presentation (label key, icon, badge) used across SubagentPane, ToolCall, PaneTabs, SessionPaneActions, and Sidebar
import { Check, CircleX, Clock, CornerUpLeft, Shield } from "lucide-react";

import { useT, type MessageKey } from "@/i18n";
import type { SubagentState } from "@/lib/types";
import { cn } from "@/lib/utils";
import { INTERRUPTED } from "@/state/transcript";
import { Spinner } from "../agentLogo";

export function isSubagentActive(state: SubagentState): boolean {
  return state === "running" || state === "waiting" || state === "requires_action";
}

export function subagentStateLabelKey(state: SubagentState, stopReason: string | null, hasPermission = false, handedBack = false): MessageKey {
  if (hasPermission || state === "requires_action") return "subagent.requiresAction";
  if (state === "running") return "subagent.running";
  if (state === "waiting") return "subagent.waiting";
  if (stopReason === "cancelled") return "subagent.cancelled";
  if (stopReason === INTERRUPTED) return "subagent.interrupted";
  if (stopReason === "error") return "subagent.failed";
  if (handedBack) return "subagent.handedBack";
  return "subagent.idle";
}

export function SubagentStateIcon({
  state,
  stopReason,
  hasPermission = false,
  handedBack = false,
  className = "size-3.5",
}: {
  state: SubagentState;
  stopReason: string | null;
  hasPermission?: boolean;
  handedBack?: boolean;
  className?: string;
}) {
  if (hasPermission || state === "requires_action") return <Shield className={cn(className, "shrink-0 text-permission")} aria-hidden />;
  if (state === "running") return <Spinner className={cn(className, "shrink-0 text-working")} aria-hidden />;
  if (state === "waiting") return <Clock className={cn(className, "shrink-0 text-working")} aria-hidden />;
  if (stopReason === "error") return <CircleX className={cn(className, "shrink-0 text-error")} aria-hidden />;
  if (stopReason === "cancelled" || stopReason === INTERRUPTED) return <CircleX className={cn(className, "shrink-0 text-muted-foreground")} aria-hidden />;
  if (handedBack) return <CornerUpLeft className={cn(className, "shrink-0 text-muted-foreground")} aria-hidden />;
  return <Check className={cn(className, "shrink-0 text-muted-foreground")} aria-hidden />;
}

export function SubagentStateBadge({
  state,
  stopReason,
  hasPermission = false,
  handedBack = false,
}: {
  state: SubagentState;
  stopReason: string | null;
  hasPermission?: boolean;
  handedBack?: boolean;
}) {
  const t = useT();
  const label = t(subagentStateLabelKey(state, stopReason, hasPermission, handedBack));
  const color =
    hasPermission || state === "requires_action"
      ? "text-permission"
      : state === "running" || state === "waiting"
        ? "text-working"
        : stopReason === "error"
          ? "text-error"
          : "text-muted-foreground";
  return (
    <span className={cn("flex shrink-0 items-center gap-1 text-xs", color)}>
      <SubagentStateIcon state={state} stopReason={stopReason} hasPermission={hasPermission} handedBack={handedBack} className="size-3.5" />
      {label}
    </span>
  );
}
