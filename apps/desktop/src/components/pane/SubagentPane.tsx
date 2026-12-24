// Read-only pane peeking at a child subagent's live transcript, tool calls, state, Stop control, and permissions
import { Activity, Bot, Clock, Square, SquareTerminal, Wrench } from "lucide-react";
import { useContext, useEffect } from "react";

import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { PaneVisibleContext, useHeldSelector } from "@/lib/visibility";
import { loadSession, subagentPaneOf, subagentTargetOf, useStore, type State } from "@/state/store";
import { isBackgroundTaskOutcome } from "@/state/transcript";
import { PermissionCard } from "./PermissionCard";
import { isSubagentActive, SubagentStateBadge } from "./subagentStatus";
import { Transcript } from "./Transcript";

/** Subagent transcript, live waiting strip, and permission prompt (shared between popped-out pane and embedded side panel). */
export function SubagentTranscriptView({ parentId, subagentId, compact = false }: { parentId: string; subagentId: string; compact?: boolean }) {
  const t = useT();
  const paneId = subagentPaneOf(parentId, subagentId);
  // Held while the tab is hidden, so its transcript skips stream updates until shown
  const sub = useStore(useHeldSelector((s: State) => s.subagents[paneId]));
  const parentRecord = useStore((s) => s.records[parentId]);
  const { cancelSubagent, cancel, respondPermission } = useStore.getState();

  if (!sub) return null;
  const { info } = sub;
  const active = isSubagentActive(info.state);
  const waitingTasks = info.state === "waiting" ? sub.transcript.backgroundTasks.filter((task) => !isBackgroundTaskOutcome(task.state)) : [];
  const lastTranscriptItem = sub.transcript.items[sub.transcript.items.length - 1];
  const hasTailWaitingCard = lastTranscriptItem?.kind === "subagent_event" && lastTranscriptItem.event === "waiting";
  const base = parentRecord?.worktree_path ?? parentRecord?.repo_path ?? info.cwd ?? undefined;

  return (
    <div className="flex min-h-0 grow flex-col">
      <Transcript
        items={sub.transcript.items}
        info={null}
        streaming={info.state === "running"}
        busy={active}
        compact={compact}
        base={base}
        sessionId={paneId}
      />

      {info.state === "waiting" && !hasTailWaitingCard && (
        <div className={cn("mb-2 flex flex-col gap-1 rounded-[10px] border bg-card px-3 py-2 text-xs", compact ? "mx-3" : "mx-5")}>
          <div className="flex items-center gap-1.5 font-medium text-working">
            <Clock className="size-3.5 shrink-0" aria-hidden />
            <span>{t("subagent.waitingForEvents")}</span>
          </div>
          {waitingTasks.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 pl-5 text-muted-foreground">
              {waitingTasks.map((task) => {
                const TaskIcon = task.type === "monitor" ? Activity : task.type === "shell" ? SquareTerminal : Wrench;
                return (
                  <li key={task.id} className="flex min-w-0 items-center gap-1.5">
                    <TaskIcon className="size-3 shrink-0" aria-hidden />
                    <span className="truncate">{task.description || task.name || task.id}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      <div data-composer-notice className={cn("pb-3 empty:hidden", compact ? "px-3" : "px-5")}>
        {sub.permissions.slice(0, 1).map((permission) => (
          <PermissionCard
            key={permission.permissionId}
            permission={permission}
            agent={parentRecord?.agent ?? ""}
            onRespond={(o) => void respondPermission(parentId, permission.permissionId, o)}
            onStop={() => void (info.can_cancel ? cancelSubagent(parentId, subagentId) : cancel(parentId))}
          />
        ))}
      </div>
    </div>
  );
}

export function SubagentPane({ index, id }: { index: number; id: string }) {
  const t = useT();
  const target = subagentTargetOf(id);
  const sub = useStore(useHeldSelector((s: State) => s.subagents[id]));
  const selected = useContext(PaneVisibleContext);
  const parentRecord = useStore((s) => (target ? s.records[target.parentId] : undefined));
  const parentLoaded = useStore((s) => (target ? (s.sessions[target.parentId]?.historyLoaded ?? true) : true));
  const focused = useStore((s) => s.focusedPane === index);
  const { focusPane, openInPane, cancelSubagent } = useStore.getState();

  useEffect(() => {
    if (selected && target && !parentLoaded) void loadSession(target.parentId);
  }, [selected, target, parentLoaded]);

  const title = sub?.info.title || t("subagent.defaultTitle");

  if (!target || !sub) {
    return (
      <section
        aria-label={t("subagent.paneLabel", { n: index + 1, title })}
        onMouseDown={() => focusPane(index)}
        className={cn("flex min-w-0 grow flex-col items-center justify-center gap-2 p-6 text-xs text-muted-foreground", focused && "bg-foreground/[0.01]")}
      >
        <Bot className="size-6 text-muted-foreground/60" aria-hidden />
        <p className="m-0">{t("subagent.missing")}</p>
        {target && parentRecord && (
          <button type="button" onClick={() => void openInPane(target.parentId, index)} className="rounded-md px-2 py-1 text-foreground hover:bg-accent">
            {t("subagent.openParent", { title: parentRecord.title })}
          </button>
        )}
      </section>
    );
  }

  const { info } = sub;
  const active = isSubagentActive(info.state);
  const hasPermission = sub.permissions.length > 0;
  const showDescription = !!info.description && info.description !== info.title;

  return (
    <section
      aria-label={t("subagent.paneLabel", { n: index + 1, title })}
      onMouseDown={() => focusPane(index)}
      className={cn("@container flex min-w-0 flex-col", focused && "bg-foreground/[0.01]")}
    >
      <header className="flex shrink-0 flex-col gap-1 border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs">
          {parentRecord && (
            <>
              <button
                type="button"
                title={t("subagent.openParent", { title: parentRecord.title })}
                onClick={() => void openInPane(target.parentId)}
                className="max-w-44 shrink truncate rounded-md px-1 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {parentRecord.title}
              </button>
              <span className="shrink-0 text-muted-foreground/50" aria-hidden>
                /
              </span>
            </>
          )}
          <Bot className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 truncate font-medium text-foreground" title={title}>
            {title}
          </span>
          {info.model && (
            <span className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground @sm:inline">{info.model}</span>
          )}
          {info.mode && (
            <span className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground @md:inline">{info.mode}</span>
          )}
          <span className="grow" />
          <SubagentStateBadge state={info.state} stopReason={info.stop_reason} hasPermission={hasPermission} handedBack={info.handed_back} />
          <span
            title={t("subagent.readOnlyHint")}
            className="hidden shrink-0 rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground @sm:inline"
          >
            {t("subagent.readOnly")}
          </span>
          {info.can_cancel && active && (
            <button
              type="button"
              aria-label={t("subagent.stopLabel", { title })}
              title={t("subagent.stopLabel", { title })}
              onClick={() => void cancelSubagent(target.parentId, target.subagentId)}
              className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-error hover:bg-accent"
            >
              <Square className="size-3 fill-current" aria-hidden />
              {t("subagent.stop")}
            </button>
          )}
        </div>
        {showDescription && <p className="m-0 line-clamp-2 text-xs text-muted-foreground">{info.description}</p>}
      </header>

      <SubagentTranscriptView parentId={target.parentId} subagentId={target.subagentId} />
    </section>
  );
}
