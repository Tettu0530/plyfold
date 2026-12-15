// A session another session's agent started with the delegate tool, shown in the starting session's side panel the way
// a subagent is: its transcript, its state and a Stop control. Unlike a subagent it is a full Plyfold session, so it
// has a composer for follow-ups too, and can be opened in a tab of its own
import { ArrowLeft, ChevronRight, Square, SquareArrowOutUpRight } from "lucide-react";
import { useEffect } from "react";

import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { delegatedPaneId, isBusyStatus, loadSession, useStore } from "@/state/store";
import type { ToolCall } from "@/state/transcript";
import { agentName, ProviderLogo, Spinner, StatusIcon, statusLabelKey } from "../icons";
import { Composer } from "./Composer";
import { PermissionCard } from "./PermissionCard";
import { QuestionForms } from "./QuestionForms";
import { Transcript } from "./Transcript";

const EMPTY: never[] = [];

/** "Codex 仕事用 · gpt-6.3-astra": which profile the session runs under, and its model when it reports one */
export function useProfileLine(sessionId: string): { agent: string; text: string } | null {
  const record = useStore((s) => s.records[sessionId]);
  const profileLabel = useStore((s) => {
    const r = s.records[sessionId];
    return r ? s.profiles.find((p) => p.name === r.profile)?.label || null : null;
  });
  const model = useStore((s) => {
    const option = s.sessions[sessionId]?.info?.config.find((o) => o.category === "model");
    return option?.choices.find((c) => c.value === option.current)?.name ?? option?.current ?? null;
  });
  if (!record) return null;
  const profile = record.profile === record.agent ? agentName(record.agent) : profileLabel || record.profile;
  return { agent: record.agent, text: [profile, model].filter(Boolean).join(" · ") };
}

export function DelegatedListRow({ mainId, sessionId }: { mainId: string; sessionId: string }) {
  const t = useT();
  const record = useStore((s) => s.records[sessionId]);
  const line = useProfileLine(sessionId);
  if (!record || !line) return null;
  return (
    <button
      type="button"
      onClick={() => useStore.getState().openSidePanel(mainId, { tab: "subagent", subagentId: `session:${sessionId}` })}
      className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent"
    >
      <StatusIcon status={record.status} chat={record.chat} className="size-3.5" />
      <span className="min-w-0 grow truncate text-foreground">{record.title}</span>
      <span className="flex min-w-0 shrink items-center gap-1 text-[11px] text-muted-foreground">
        <ProviderLogo agent={line.agent} className="size-3" />
        <span className="truncate">{line.text}</span>
      </span>
      <span className="shrink-0 text-[11px] text-muted-foreground">{t(statusLabelKey(record.status, record.chat))}</span>
    </button>
  );
}

export function DelegatedSessionView({ mainId, sessionId, showBack }: { mainId: string; sessionId: string; showBack: boolean }) {
  const t = useT();
  const record = useStore((s) => s.records[sessionId]);
  const view = useStore((s) => s.sessions[sessionId]);
  const queue = useStore((s) => s.queues[sessionId]);
  const line = useProfileLine(sessionId);
  const { openSidePanel, openInPane, submitPrompt, cancel, respondPermission, setCategory, unqueue, sendQueuedNow } = useStore.getState();

  useEffect(() => {
    void loadSession(sessionId);
  }, [sessionId]);

  if (!record || !view || !line) return <p className="p-4 text-xs text-muted-foreground">{t("subagent.missing")}</p>;
  const busy = isBusyStatus(record.status);
  const stopLabel = t("subagent.stopLabel", { title: record.title });
  return (
    <div className="flex min-h-0 grow flex-col">
      <div className="flex shrink-0 flex-col gap-1 border-b px-2 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5 text-xs">
          {showBack && (
            <button
              type="button"
              aria-label={t("side.backToList")}
              title={t("side.backToList")}
              onClick={() => openSidePanel(mainId, { tab: "subagent", subagentId: null })}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" aria-hidden />
            </button>
          )}
          <span className="min-w-0 truncate font-medium text-foreground" title={record.title}>
            {record.title}
          </span>
          <span className="grow" />
          <StatusIcon status={record.status} chat={record.chat} className="size-3.5" />
          {busy && (
            <button
              type="button"
              aria-label={stopLabel}
              title={stopLabel}
              onClick={() => void cancel(sessionId)}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-error hover:bg-accent"
            >
              <Square className="size-2.5 fill-current" aria-hidden />
            </button>
          )}
          <button
            type="button"
            aria-label={t("subagent.openInTab")}
            title={t("subagent.openInTab")}
            onClick={() => void openInPane(sessionId)}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <SquareArrowOutUpRight className="size-3.5" aria-hidden />
          </button>
        </div>
        <div className="flex min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground">
          <ProviderLogo agent={line.agent} className="size-3" />
          <span className="truncate">{line.text}</span>
          {record.branch && <span className="truncate font-mono text-[11px]">{record.branch}</span>}
        </div>
      </div>
      <Transcript
        items={view.transcript.items}
        info={view.info}
        streaming={record.status === "working"}
        busy={view.transcript.inTurn}
        compact
        base={record.worktree_path ?? record.repo_path ?? undefined}
        sessionId={sessionId}
      />
      <div className={cn("px-3", view.permissions.length === 0 && view.forms.length === 0 && "hidden")}>
        {view.permissions.slice(0, 1).map((permission) => (
          <PermissionCard
            key={permission.permissionId}
            permission={permission}
            agent={record.agent}
            onRespond={(o) => void respondPermission(sessionId, permission.permissionId, o)}
            onStop={() => void cancel(sessionId)}
          />
        ))}
        <QuestionForms session={sessionId} forms={view.forms} />
      </div>
      <Composer
        scope={sessionId}
        agent={record.agent}
        info={view.info}
        disabled={record.status === "starting"}
        busy={view.transcript.inTurn}
        placeholder={
          record.status === "closed" || record.status === "error"
            ? t("pane.placeholderRestart")
            : view.permissions.length
              ? t("pane.placeholderPermission")
              : view.transcript.inTurn
                ? t("pane.placeholderWorking")
                : t("pane.placeholder")
        }
        onSend={(text, attachments) => submitPrompt(sessionId, text, attachments)}
        onStop={() => void cancel(sessionId)}
        queue={queue ?? EMPTY}
        onUnqueue={(k) => unqueue(sessionId, k)}
        onSendQueued={(key) => sendQueuedNow(sessionId, key)}
        root={record.worktree_path ?? record.repo_path}
        commands={view.info?.commands ?? EMPTY}
        onSet={(c, v) => void setCategory(sessionId, c, v)}
      />
    </div>
  );
}

/** Plyfold's delegate tool, however the agent names its MCP tools (mcp__plyfold-mailbox__delegate, plyfold-mailbox.delegate) */
export function isDelegateCall(tool: Pick<ToolCall, "toolName" | "title">): boolean {
  const name = `${tool.toolName ?? ""} ${tool.title}`;
  return /plyfold[-_]mailbox/.test(name) && /\bdelegate\b/.test(name) && !/list_profiles/.test(name);
}

/** The session a delegate call started, from the tool's result ({"session": ...}); null until it has answered */
function delegatedSession(tool: ToolCall): string | null {
  const text = tool.result.trim();
  const start = text.indexOf("{");
  if (start < 0) return null;
  try {
    const value = JSON.parse(text.slice(start)) as { session?: unknown };
    return typeof value.session === "string" ? value.session : null;
  } catch {
    return null;
  }
}

/** A delegate call in the asking session's transcript: the delegated session's card, which opens it in the side panel */
export function DelegateCall({ tool, parentId }: { tool: ToolCall; parentId?: string }) {
  const t = useT();
  const child = delegatedSession(tool);
  const record = useStore((s) => (child ? s.records[child] : undefined));
  const line = useProfileLine(child ?? "");
  const failed = tool.status === "failed" || (!child && tool.status === "completed");
  const open = () => {
    if (child && parentId) useStore.getState().openSidePanel(parentId, { tab: "subagent", subagentId: delegatedPaneId(child) });
  };
  return (
    <div className="overflow-hidden rounded-[10px] border bg-card text-xs">
      <button
        type="button"
        disabled={!record || !parentId}
        onClick={open}
        className="flex w-full min-w-0 items-center gap-2 px-2.5 py-2 text-left enabled:hover:bg-accent/50"
      >
        {record ? (
          <StatusIcon status={record.status} chat={record.chat} className="size-3.5" />
        ) : failed ? null : (
          <Spinner className="size-3.5 shrink-0 text-working" aria-hidden />
        )}
        <span className="min-w-0 truncate text-foreground">{record?.title ?? (failed ? t("subagent.delegateFailed") : t("subagent.delegateStarting"))}</span>
        {line && (
          <span className="flex min-w-0 shrink items-center gap-1 text-muted-foreground">
            <ProviderLogo agent={line.agent} className="size-3" />
            <span className="truncate">{line.text}</span>
          </span>
        )}
        <span className="grow" />
        {record && <span className="shrink-0 text-muted-foreground">{t(statusLabelKey(record.status, record.chat))}</span>}
        {record && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
      </button>
      {failed && tool.result && <p className="m-0 border-t px-3 py-2 wrap-anywhere whitespace-pre-wrap text-error">{tool.result.slice(0, 500)}</p>}
    </div>
  );
}
