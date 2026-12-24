// The states of a session and of a background task: their names, icons and colors. No store here: the phone's page
// (src/remote) draws them too
import { Check, Circle, Clock, CircleQuestionMark, CircleX, Hourglass, Shield, PowerOff, SquareStop, type LucideIcon } from "lucide-react";

import { t, useT, type MessageKey } from "@/i18n";
import type { SessionStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { BackgroundTaskOutcome } from "@/state/transcript";
import { Spinner } from "./agentLogo";

const TASK_OUTCOME = {
  completed: { task: "notifications.backgroundCompleted", monitor: "notifications.monitorCompleted", Icon: Check, color: "text-muted-foreground" },
  failed: { task: "notifications.backgroundFailed", monitor: "notifications.monitorFailed", Icon: CircleX, color: "text-error" },
  stopped: { task: "notifications.backgroundStopped", monitor: "notifications.monitorStopped", Icon: SquareStop, color: "text-muted-foreground" },
} as const;

export function taskOutcomePresentation(type: string, state: BackgroundTaskOutcome) {
  const { task, monitor, Icon, color } = TASK_OUTCOME[state];
  return { label: type === "monitor" ? monitor : task, Icon, color };
}

interface StatusMeta {
  /** Dictionary key for the display name */
  labelKey: MessageKey;
  /** Display name (resolved in the current language on every read) */
  readonly label: string;
  Icon: LucideIcon;
  /** Tailwind text color */
  color: string;
}

const statusMeta = (labelKey: MessageKey, rest: Omit<StatusMeta, "labelKey" | "label">): StatusMeta => ({
  labelKey,
  get label() {
    return t(labelKey);
  },
  ...rest,
});

export const STATUS: Record<SessionStatus, StatusMeta> = {
  starting: statusMeta("status.starting", { Icon: Spinner, color: "text-muted-foreground" }),
  working: statusMeta("status.working", { Icon: Spinner, color: "text-working" }),
  awaiting_permission: statusMeta("status.awaitingPermission", { Icon: Shield, color: "text-permission" }),
  stalled: statusMeta("status.stalled", { Icon: Hourglass, color: "text-stalled" }),
  error: statusMeta("status.error", { Icon: CircleX, color: "text-error" }),
  idle: statusMeta("status.idle", { Icon: Circle, color: "text-muted-foreground" }),
  closed: statusMeta("status.closed", { Icon: PowerOff, color: "text-muted-foreground" }),
  // Suspended to free memory: to the person it is simply idle
  suspended: statusMeta("status.idle", { Icon: Circle, color: "text-muted-foreground" }),
};

/**
 * A conversation is answering rather than working, and a form prompt is waiting for an answer rather than a permission.
 * `resting`: working, but only waiting for its subagents
 */
export function statusLabelKey(status: SessionStatus, chat?: boolean, asking?: boolean, resting?: boolean): MessageKey {
  if (status === "awaiting_permission" && asking) return "status.awaitingAnswer";
  if (status === "working" && resting) return "status.waitingSubagents";
  return chat && status === "working" ? "status.answering" : STATUS[status].labelKey;
}

export function StatusIcon({
  status,
  chat,
  asking,
  resting,
  className,
}: {
  status: SessionStatus;
  chat?: boolean;
  asking?: boolean;
  /** Working, but only waiting for its subagents: a still clock instead of the spinner */
  resting?: boolean;
  className?: string;
}) {
  const t = useT();
  const restingNow = status === "working" && !!resting;
  const m = restingNow ? { ...STATUS.working, Icon: Clock, color: "text-muted-foreground" } : STATUS[status];
  const Icon = status === "awaiting_permission" && asking ? CircleQuestionMark : m.Icon;
  return (
    <Icon role="img" aria-label={t(statusLabelKey(status, chat, asking, resting))} strokeWidth={2.25} className={cn("size-3.5 shrink-0", m.color, className)} />
  );
}
