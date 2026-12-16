import { isStopped } from "@/lib/types";
// A session another session's agent started with the delegate tool, shown in the starting session's side panel the way
// a subagent is: its transcript, its state and a Stop control. Unlike a subagent it is a full Plyfold session, so it
// has a composer for follow-ups too, and can be opened in a tab of its own
import { useEffect } from "react";

import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { CHILD_LIST, delegatedPaneId, isBusyStatus, loadSession, useStore } from "@/state/store";
import type { ToolCall } from "@/state/transcript";
import { seconds } from "@/lib/format";
import { agentName, Spinner } from "../icons";
import { ChildCard, ChildHeader, ChildRow, sessionAsChild } from "./ChildCard";
import { useNow } from "./useNow";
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
    <ChildRow
      title={record.title}
      chip={{ agent: line.agent, text: line.text }}
      state={sessionAsChild(record.status)}
      onOpen={() => useStore.getState().openSidePanel(mainId, { tab: "subagent", subagentId: delegatedPaneId(sessionId) })}
      stopLabel={t("subagent.stopLabel", { title: record.title })}
      onStop={isBusyStatus(record.status) ? () => void useStore.getState().cancel(sessionId) : undefined}
    />
  );
}

export function DelegatedSessionView({ mainId, sessionId, onBack }: { mainId: string; sessionId: string; onBack?: () => void }) {
  const t = useT();
  const record = useStore((s) => s.records[sessionId]);
  const view = useStore((s) => s.sessions[sessionId]);
  const queue = useStore((s) => s.queues[sessionId]);
  const line = useProfileLine(sessionId);
  const { openSidePanel, submitPrompt, cancel, respondPermission, setCategory, unqueue, sendQueuedNow } = useStore.getState();

  useEffect(() => {
    void loadSession(sessionId);
  }, [sessionId]);

  if (!record || !view || !line) return <p className="p-4 text-xs text-muted-foreground">{t("subagent.missing")}</p>;
  const busy = isBusyStatus(record.status);
  const stopLabel = t("subagent.stopLabel", { title: record.title });
  return (
    <div className="flex min-h-0 grow flex-col">
      <ChildHeader
        title={record.title}
        chip={{ agent: line.agent, text: line.text }}
        subtitle={record.branch}
        state={sessionAsChild(record.status)}
        onBack={onBack ?? (() => openSidePanel(mainId, { tab: "subagent", subagentId: CHILD_LIST }))}
        stopLabel={stopLabel}
        onStop={busy ? () => void cancel(sessionId) : undefined}
      />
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
          isStopped(record.status)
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
  const childState = record ? sessionAsChild(record.status) : null;
  const running = childState?.state === "running" || childState?.state === "requires_action";
  const now = useNow(running, record?.created_at ?? null);
  const time = record ? seconds(Math.max(0, (running ? now : record.updated_at) - record.created_at)) : null;
  if (!record || !line || !childState) {
    return (
      <div className="overflow-hidden rounded-[10px] border bg-card text-xs">
        <p className="m-0 flex items-center gap-2 px-2.5 py-2 text-muted-foreground">
          {!failed && <Spinner className="size-3.5 shrink-0 text-working" aria-hidden />}
          {failed ? t("subagent.delegateFailed") : t("subagent.delegateStarting")}
        </p>
        {failed && tool.result && <p className="m-0 border-t px-3 py-2 wrap-anywhere whitespace-pre-wrap text-error">{tool.result.slice(0, 500)}</p>}
      </div>
    );
  }
  return (
    <ChildCard
      title={record.title}
      chip={{ agent: line.agent, text: line.text }}
      subtitle={record.branch}
      state={childState}
      time={time}
      openLabel={t("subagent.openPane", { title: record.title })}
      onOpen={parentId ? () => useStore.getState().openSidePanel(parentId, { tab: "subagent", subagentId: delegatedPaneId(record.id) }) : undefined}
      stopLabel={t("subagent.stopLabel", { title: record.title })}
      onStop={running ? () => void useStore.getState().cancel(record.id) : undefined}
    />
  );
}
