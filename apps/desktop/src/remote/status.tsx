import { Circle, CircleQuestionMark, CircleX, Hourglass, PowerOff, Shield, type LucideIcon } from "lucide-react";
import { memo } from "react";

import { AgentLogo, Spinner } from "@/components/agentLogo";
import { useT, type MessageKey } from "@/i18n";
import { age } from "@/lib/format";
import type { SessionStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { RemoteSession, Waiting } from "./feed";
import { go } from "./nav";

const STATUS: Record<SessionStatus, { Icon: LucideIcon; label: MessageKey; color: string }> = {
  starting: { Icon: Spinner, label: "status.starting", color: "text-muted-foreground" },
  working: { Icon: Spinner, label: "status.working", color: "text-working" },
  awaiting_permission: { Icon: Shield, label: "status.awaitingPermission", color: "text-permission" },
  stalled: { Icon: Hourglass, label: "status.stalled", color: "text-stalled" },
  error: { Icon: CircleX, label: "status.error", color: "text-error" },
  idle: { Icon: Circle, label: "status.idle", color: "text-muted-foreground" },
  suspended: { Icon: Circle, label: "status.idle", color: "text-muted-foreground" },
  closed: { Icon: PowerOff, label: "status.closed", color: "text-muted-foreground" },
};

/** A turn is on */
export const isRunning = (status: SessionStatus) => status === "starting" || status === "working" || status === "awaiting_permission" || status === "stalled";

export function Status({ session, asking }: { session: RemoteSession; asking: boolean }) {
  const t = useT();
  const { Icon, label, color } =
    asking && session.status === "awaiting_permission"
      ? { Icon: CircleQuestionMark, label: "status.awaitingAnswer" as const, color: "text-permission" }
      : STATUS[session.status];
  return (
    <span className={cn("flex shrink-0 items-center gap-1.5 text-xs", color)}>
      <Icon className="size-3.5" aria-hidden />
      {t(label)}
    </span>
  );
}

export const isAsking = (session: RemoteSession, waiting: Waiting[]) => waiting.some((w) => w.session_id === session.id && w.kind === "question");

/** A session in a list. `selected`: it is open beside the list */
export const SessionRow = memo(function SessionRow({ session, asking, selected }: { session: RemoteSession; asking: boolean; selected: boolean }) {
  return (
    <li>
      <button
        type="button"
        aria-current={selected || undefined}
        onClick={() => go({ page: "session", session: session.id })}
        className={cn("flex min-h-16 w-full items-center gap-3 px-4 py-2.5 text-left active:bg-accent", selected && "bg-accent")}
      >
        <AgentLogo agent={session.agent} className="size-5" />
        <span className="flex min-w-0 grow flex-col gap-1">
          <span className="flex items-baseline gap-3">
            <span className="min-w-0 grow truncate font-medium">{session.title}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{age(session.updated_at)}</span>
          </span>
          <span className="flex items-center gap-3 text-xs text-muted-foreground">
            {/* Resting is the usual state: it goes without saying */}
            {session.status !== "idle" && session.status !== "suspended" && session.status !== "closed" && <Status session={session} asking={asking} />}
            {session.folder && <span className="truncate">{session.folder}</span>}
          </span>
        </span>
      </button>
    </li>
  );
});
