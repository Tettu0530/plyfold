import { ContextMenu } from "radix-ui";
import { MessageSquare, Pencil, Pin, PinOff, Square, Trash2, Workflow } from "lucide-react";
import { memo, useRef, useState } from "react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { SessionRecord, UltraRun } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ultraPaneOf } from "@/state/paneIds";
import { useStore } from "@/state/store";
import { startDrag } from "./pane/dnd";
import { StatusSign, STATUS_KEY } from "./pane/workflowParts";
import { RowNameInput } from "./RowNameInput";
import { SESSION_ROW } from "./SessionLines";
import { MENU_ITEM, pickByKey, Shortcut } from "./SessionMenu";

/**
 * An Ultra Workflow in the sidebar. `first`: it stands for its session, so it is pinned, placed and deleted as that
 * session is. The others belong to a session with a row of its own
 */
export const UltraRow = memo(function UltraRow({
  run,
  record,
  first,
  age,
  compact,
  renaming,
  setRenaming,
  focused,
  open,
  repo,
}: {
  run: UltraRun;
  record: SessionRecord;
  first: boolean;
  age: string;
  compact: boolean;
  renaming: boolean;
  setRenaming: (id: string | null) => void;
  focused: boolean;
  open: boolean;
  repo?: string;
}) {
  const t = useT();
  const unread = useStore((s) => (first ? s.unread[record.id] : undefined));
  const status = t(run.asks ? "subagent.wfQuestionWaiting" : STATUS_KEY[run.status]);
  const active = run.asks || run.status === "running" || run.status === "pending" || run.status === "failed";
  const row = (
    <a
      href="#"
      data-reorder-row={first ? record.id : undefined}
      draggable={false}
      onPointerDown={(e) => {
        if (first && !renaming) startDrag(e, () => ({ kind: "session", id: record.id, title: run.title, tab: ultraPaneOf(record.id, run.id) }));
      }}
      aria-current={focused ? "true" : undefined}
      title={compact ? run.title : undefined}
      onClick={(e) => {
        e.preventDefault();
        if (renaming) return;
        // The session it stands for comes first when its agent waits for an answer
        if (first) void useStore.getState().switchToSession(record.id);
        else useStore.getState().openUltra(record.id, run.id);
      }}
      className={cn(SESSION_ROW, compact ? "mb-0.5 px-2 py-1.5" : "mb-1 p-2", focused ? "bg-accent" : open && "bg-accent/45")}
    >
      <span className="flex min-w-0 items-center gap-2">
        <Workflow className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        {renaming ? (
          <RowNameInput
            label={t("sidebar.renameUltra")}
            name={run.title}
            onSave={(name) => void useStore.getState().renameUltra(run, name).catch(console.error)}
            onClose={() => setRenaming(null)}
          />
        ) : (
          <span className="min-w-0 grow truncate">{run.title}</span>
        )}
        {unread && (
          <span role="img" aria-label={t("sidebar.unread")} className={cn("size-1.5 shrink-0 rounded-full", unread.error ? "bg-error" : "bg-foreground")} />
        )}
        <span role="img" aria-label={status} title={status} className="flex shrink-0 items-center">
          <StatusSign status={run.asks ? "pending" : run.status} className="size-3" />
        </span>
      </span>
      {!compact && (
        <span className="flex min-w-0 items-center gap-2 pl-[22px] text-xs text-muted-foreground">
          {active && (
            <span
              className={cn(
                "min-w-0 truncate",
                run.status === "failed" ? "text-error" : run.asks || run.status === "pending" ? "text-permission" : "text-working",
              )}
            >
              {status}
            </span>
          )}
          {run.total > 0 && !run.asks && (
            <span className="shrink-0 font-mono tabular" title={t("subagent.wfAgentsDone", { done: run.done, count: run.total })}>
              {run.done}/{run.total}
            </span>
          )}
          {repo && <span className="min-w-0 truncate">{repo}</span>}
          <span className="ml-auto shrink-0 font-mono tabular">{age}</span>
        </span>
      )}
    </a>
  );
  return (
    <UltraMenu run={run} record={record} first={first} onRename={() => setRenaming(run.id)}>
      {row}
    </UltraMenu>
  );
});

function UltraMenu({
  run,
  record,
  first,
  onRename,
  children,
}: {
  run: UltraRun;
  record: SessionRecord;
  first: boolean;
  onRename: () => void;
  children: React.ReactNode;
}) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  // As in SessionMenu: the menu must not take the focus back from the field
  const renamePicked = useRef(false);
  const s = useStore.getState();
  // The menu stays open until it is done, to say why when it could not
  const act = (work: () => Promise<unknown>) => (e: Event) => {
    e.preventDefault();
    const menu = e.currentTarget as HTMLElement | null;
    setError(null);
    work()
      .then(() => menu?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })))
      .catch((err: unknown) => setError(String(err)));
  };
  const running = run.status === "running";
  const pinned = record.pinned_at != null;
  return (
    <ContextMenu.Root onOpenChange={(o) => !o && setError(null)}>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          className="z-[80] flex min-w-52 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground shadow-[0_8px_24px_var(--shadow-color)]"
          onCloseAutoFocus={(e) => {
            if (!renamePicked.current) return;
            renamePicked.current = false;
            e.preventDefault();
          }}
          onKeyDown={pickByKey}
        >
          <ContextMenu.Item
            data-key="r"
            className={MENU_ITEM}
            onSelect={() => {
              renamePicked.current = true;
              onRename();
            }}
          >
            <Pencil className="size-3.5 text-muted-foreground" aria-hidden />
            {t("sessionMenu.rename")}
            <Shortcut k="r" />
          </ContextMenu.Item>
          {first && (
            <ContextMenu.Item data-key="p" className={MENU_ITEM} onSelect={act(() => s.arrangeSessions([{ id: record.id, pinned: !pinned, rank: null }]))}>
              {pinned ? <PinOff className="size-3.5 text-muted-foreground" aria-hidden /> : <Pin className="size-3.5 text-muted-foreground" aria-hidden />}
              {t(pinned ? "sessionMenu.unpin" : "sessionMenu.pin")}
              <Shortcut k="p" />
            </ContextMenu.Item>
          )}
          {first && (
            <ContextMenu.Item data-key="o" className={MENU_ITEM} onSelect={() => void s.switchToSession(record.id, true)}>
              <MessageSquare className="size-3.5 text-muted-foreground" aria-hidden />
              {t("sessionMenu.openConversation")}
              <Shortcut k="o" />
            </ContextMenu.Item>
          )}
          <ContextMenu.Item data-key="s" className={MENU_ITEM} disabled={!running} onSelect={act(() => api.stopWorkflow(run.id))}>
            <Square className="size-3.5 text-muted-foreground" aria-hidden />
            {t("sessionMenu.stop")}
            <Shortcut k="s" />
          </ContextMenu.Item>
          {first && (
            <>
              <ContextMenu.Separator className="my-0.5 h-px bg-border" />
              <ContextMenu.Item
                data-key="d"
                className={cn(MENU_ITEM, "text-error data-[highlighted]:bg-error/10")}
                onSelect={act(async () => {
                  // It would go on out of sight
                  if (running) await api.stopWorkflow(run.id);
                  await s.trashSession(record.id);
                })}
              >
                <Trash2 className="size-3.5" aria-hidden />
                {t("sessionMenu.delete")}
                <Shortcut k="d" />
              </ContextMenu.Item>
            </>
          )}
          {error && (
            <p role="alert" className="m-0 max-w-64 px-2 py-1 text-xs text-error">
              {error}
            </p>
          )}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
