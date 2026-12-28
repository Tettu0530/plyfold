import { Workflow } from "lucide-react";
import { memo } from "react";

import { AgentLogo, builtInAgentName } from "@/components/agentLogo";
import { SESSION_ROW, SessionLines } from "@/components/SessionLines";
import { age } from "@/lib/format";
import type { SessionStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useGo } from "./computers";
import type { RemoteSession, Waiting } from "./feed";

/** A turn is on */
export const isRunning = (status: SessionStatus) => status === "starting" || status === "working" || status === "awaiting_permission" || status === "stalled";

export const profileName = (p: { profile: string; agent: string; label: string | null }) =>
  (p.profile === p.agent ? builtInAgentName(p.agent) : null) ?? (p.label || p.profile);

export const isAsking = (session: RemoteSession, waiting: Waiting[]) => waiting.some((w) => w.session_id === session.id && w.kind === "question");

/** A session in a list. `selected`: it is open beside the list */
export const SessionRow = memo(function SessionRow({
  session,
  asking,
  selected,
  repo = false,
}: {
  session: RemoteSession;
  asking: boolean;
  selected: boolean;
  /** Name its folder: the list around it does not */
  repo?: boolean;
}) {
  const go = useGo();
  return (
    <button
      type="button"
      aria-current={selected || undefined}
      onClick={() => go({ page: "session", session: session.id })}
      className={cn(SESSION_ROW, "min-h-15 w-full justify-center px-2 py-2.5 text-left active:bg-accent", selected && "bg-accent")}
    >
      <SessionLines
        logo={session.ultra ? <Workflow className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /> : <AgentLogo agent={session.agent} />}
        title={session.title}
        status={session.status}
        chat={session.chat}
        asking={asking}
        profile={profileName(session)}
        repo={repo ? (session.folder ?? undefined) : undefined}
        age={age(session.updated_at)}
      />
    </button>
  );
});
