// What an agent asked, and the subagents it ran, in the transcript. Ordinary tool calls are in ToolCalls.tsx
import { Activity, Check, CircleX, Clock, CornerUpLeft, Radio, SquareTerminal, Wrench } from "lucide-react";
import { memo, useEffect, useState } from "react";

import { useT } from "@/i18n";
import { seconds } from "@/lib/format";

import { cn } from "@/lib/utils";
import { subagentPaneOf, useStore } from "@/state/store";
import { isBackgroundTaskOutcome, type SubagentCallItem, type SubagentEventItem, type SubagentHandbackItem } from "@/state/transcript";
import { Marked } from "./Marked";
import { ProviderLogo, Spinner } from "../icons";
import { Markdown, openLink } from "./Markdown";
import { isSubagentActive } from "./subagentStatus";
import { ChildCard } from "./ChildCard";
import { useNow } from "./useNow";
import { TOOL_FRAME, ToolDisclosure } from "./ToolCalls";

/** ToolText for the app window: links to files open in Plyfold */
export const WindowToolText = { Markdown, openLink };

/** A child subagent launched by this session. Click to open its read-only transcript pane (Peek). */
export const SubagentCall = memo(function SubagentCall({
  item,
  itemIndex,
  sessionId,
  query,
  active,
}: {
  item: SubagentCallItem;
  itemIndex: number;
  sessionId?: string;
  query?: string;
  active: number | null;
}) {
  const t = useT();
  // Only what the card shows: the subagent's transcript changes on every streamed chunk
  const paneId = sessionId ? subagentPaneOf(sessionId, item.subagentId) : null;
  const liveInfo = useStore((s) => (paneId ? s.subagents[paneId]?.info : undefined));
  const hasPermission = useStore((s) => (paneId ? (s.subagents[paneId]?.permissions.length ?? 0) > 0 : false));
  const pendingTask = useStore((s) =>
    paneId ? s.subagents[paneId]?.transcript.backgroundTasks.find((task) => !isBackgroundTaskOutcome(task.state)) : undefined,
  );
  const title = liveInfo?.title || item.title || t("subagent.defaultTitle");
  const description = liveInfo?.description ?? item.description;
  const state = liveInfo?.state ?? item.state;
  const stopReason = liveInfo?.stop_reason ?? item.stopReason;
  const canCancel = liveInfo?.can_cancel ?? item.canCancel;
  const handedBack = liveInfo?.handed_back || item.handedBack || false;
  const running = isSubagentActive(state);
  const now = useNow(running && item.startedAt != null, item.startedAt);
  const elapsed = item.startedAt != null ? (running ? now : (item.endedAt ?? item.startedAt)) - item.startedAt : null;
  const time = elapsed != null && (running || elapsed >= 100) ? seconds(Math.max(0, elapsed)) : null;
  const model = liveInfo?.model;
  const waitingTask = state === "waiting" ? pendingTask : undefined;
  const waitingLine = waitingTask ? t("subagent.waitingDetail", { task: waitingTask.description || waitingTask.name || waitingTask.id }) : null;
  const subtitle = waitingLine ?? (description && description !== title ? description : null);
  const canOpen = !!sessionId;
  // A subagent runs as its parent's agent: the chip shows that agent's logo with the model
  const parentAgent = useStore((s) => (sessionId ? s.records[sessionId]?.agent : undefined));
  const stopLabel = t("subagent.stopLabel", { title });

  return (
    <ChildCard
      itemIndex={itemIndex}
      title={title}
      titleNode={query ? <Marked text={title} query={query} active={active} /> : undefined}
      chip={{ logo: parentAgent && <ProviderLogo agent={parentAgent} className="size-3" />, text: model ?? null }}
      subtitle={subtitle}
      subtitleNode={query && !waitingLine && subtitle ? <Marked text={subtitle} query={query} active={active} /> : undefined}
      subtitleActive={!!waitingLine}
      state={{ state, stopReason, hasPermission, handedBack }}
      time={time}
      openLabel={t("subagent.openPane", { title })}
      onOpen={canOpen ? () => sessionId && useStore.getState().openSubagent(sessionId, item.subagentId) : undefined}
      stopLabel={stopLabel}
      onStop={canOpen && canCancel && running ? () => void useStore.getState().cancelSubagent(sessionId, item.subagentId) : undefined}
    />
  );
});

/** Dedicated card for a subagent handing back its final report to the parent/main session. */
export const SubagentHandbackCall = memo(function SubagentHandbackCall({
  item,
  itemIndex,
  base,
  query,
  active,
}: {
  item: SubagentHandbackItem;
  itemIndex: number;
  base?: string;
  query?: string;
  active: number | null;
}) {
  const t = useT();
  // A handback still being sent starts open; a finished one starts folded, like finished tasks
  const [expanded, setExpanded] = useState(item.status === "sending");
  const current = active != null;
  const open = expanded || current;
  useEffect(() => {
    if (current) setExpanded(true);
  }, [current]);

  const sending = item.status === "sending";
  const now = useNow(sending && item.startedAt != null, item.startedAt);
  const elapsed = item.startedAt != null ? (sending ? now : (item.endedAt ?? item.startedAt)) - item.startedAt : null;
  const time = elapsed != null && (sending || elapsed >= 100) ? seconds(Math.max(0, elapsed)) : null;

  const statusNode =
    item.status === "sending" ? (
      <span className="flex items-center gap-1 text-xs text-working">
        <Spinner className="size-3.5" aria-hidden />
        {t("subagent.handbackSending")}
      </span>
    ) : item.status === "failed" ? (
      <span className="flex items-center gap-1 text-xs text-error">
        <CircleX className="size-3.5" aria-hidden />
        {t("subagent.handbackFailed")}
      </span>
    ) : (
      <span className="flex items-center gap-1 text-xs text-working">
        <Check className="size-3.5" aria-hidden />
        {t("subagent.handbackDelivered")}
      </span>
    );

  return (
    <div data-find-item={itemIndex} className={TOOL_FRAME}>
      <ToolDisclosure
        icon={CornerUpLeft}
        title={t("subagent.handbackTitle")}
        titleClassName="text-xs font-medium text-foreground"
        status={
          <span className="flex items-center gap-1.5">
            {statusNode}
            {time && <span className="font-mono text-xs text-muted-foreground tabular">{time}</span>}
          </span>
        }
        open={open}
        onToggle={item.message ? () => setExpanded((v) => !v) : undefined}
      >
        {item.message && (
          <div className="border-t px-3.5 py-3">
            <Markdown text={item.message} base={base} needle={query} activeOccurrence={active} />
          </div>
        )}
      </ToolDisclosure>
    </div>
  );
});

/** Dedicated timeline indicator when a subagent yields to wait for background events or resumes when an event arrives. */
export const SubagentEventCard = memo(function SubagentEventCard({ item, liveWaiting }: { item: SubagentEventItem; liveWaiting?: boolean }) {
  const t = useT();
  if (item.event === "resumed") {
    return (
      <div className="flex flex-col gap-1 py-1 text-xs text-muted-foreground">
        <div className="flex items-center gap-2">
          <span className="h-px grow bg-border" />
          <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
            <Radio className="size-3 text-working" aria-hidden />
            {t("subagent.eventResumed")}
          </span>
          <span className="h-px grow bg-border" />
        </div>
        {item.summary && <p className="m-0 text-center font-mono text-[11px] wrap-anywhere text-muted-foreground/80 select-text">{item.summary}</p>}
      </div>
    );
  }

  return (
    <div className={cn(TOOL_FRAME, "px-3 py-2 text-xs")}>
      <div className={cn("flex items-center gap-2 font-medium", liveWaiting ? "text-working" : "text-muted-foreground")}>
        <Clock className="size-3.5 shrink-0" aria-hidden />
        <span>{t(liveWaiting ? "subagent.waitingForEvents" : "subagent.waitedForEvents")}</span>
      </div>
      {item.tasks && item.tasks.length > 0 && (
        <ul className="m-0 mt-1.5 flex list-none flex-col gap-1 p-0 pl-5 text-muted-foreground">
          {item.tasks.map((task) => {
            const TaskIcon = task.taskType === "monitor" ? Activity : task.taskType === "shell" ? SquareTerminal : Wrench;
            return (
              <li key={task.id} className="flex min-w-0 items-center gap-1.5">
                <TaskIcon className="size-3 shrink-0" aria-hidden />
                <span className="truncate select-text" title={task.label}>
                  {task.label}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});
