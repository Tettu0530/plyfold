// A session as one row of the list. No store here: the phone's page (src/remote) draws it too
import { useT } from "@/i18n";
import type { SessionStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { STATUS, StatusIcon, statusLabelKey } from "./status";

export const SESSION_ROW = "relative flex flex-col gap-1 rounded-lg text-foreground no-underline hover:bg-accent data-[state=open]:bg-accent";

export function SessionLines({
  logo,
  title,
  marks,
  status,
  chat = false,
  asking = false,
  resting = false,
  compact = false,
  profile,
  repo,
  age,
}: {
  logo: React.ReactNode;
  title: React.ReactNode;
  /** Between the title and the state: what else needs a look */
  marks?: React.ReactNode;
  status: SessionStatus;
  chat?: boolean;
  asking?: boolean;
  /** The turn waits for subagents */
  resting?: boolean;
  /** One line */
  compact?: boolean;
  profile: string;
  repo?: string;
  age: string;
}) {
  const t = useT();
  const color = resting && status === "working" ? "text-muted-foreground" : STATUS[status].color;
  const quiet = status === "idle" || status === "suspended" || status === "closed" || status === "starting";
  const label = t(statusLabelKey(status, chat, asking, resting));
  return (
    <>
      <span className="flex min-w-0 items-center gap-2">
        {logo}
        {typeof title === "string" ? <span className="min-w-0 grow truncate">{title}</span> : title}
        {marks}
        {/* Only the icon on the title line, so the title keeps its width; the word goes on the line below */}
        <span role="img" aria-label={label} title={label} className={cn("flex shrink-0 items-center", quiet ? "text-muted-foreground" : color)}>
          <StatusIcon status={status} chat={chat} asking={asking} resting={resting} className="size-3" />
        </span>
      </span>
      {!compact && (
        <span className="flex min-w-0 items-center gap-2 pl-[22px] text-xs text-muted-foreground">
          {/* The word only while something is going on: a quiet session adds nothing */}
          {!quiet && <span className={cn("min-w-0 truncate", color)}>{label}</span>}
          {/* Gives way before the word does */}
          <span className="min-w-0 shrink-[99999] truncate">{profile}</span>
          {repo && <span className="min-w-0 shrink-[99999] truncate">{repo}</span>}
          <span className="ml-auto shrink-0 font-mono tabular">{age}</span>
        </span>
      )}
    </>
  );
}
