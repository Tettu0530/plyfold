import { Bell, Check, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useT, type MessageKey } from "@/i18n";
import { age } from "@/lib/format";
import type { SessionStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore, visibleSessions, isAsking, isListedRecord, type NotificationReadTarget } from "@/state/store";
import { isBackgroundTaskOutcome } from "@/state/transcript";
import { StatusIcon, taskOutcomePresentation } from "./icons";

interface Item {
  id: string;
  title: string;
  status: SessionStatus;
  asking?: boolean;
  background?: { id: string; Icon: LucideIcon; detail: string };
  reason: string;
  color: string;
  at: number;
  /** Needs attention (permission request, user question, unresponsive agent, error) */
  urgent: boolean;
  read: boolean;
  target: NotificationReadTarget;
}

// Reasons are stored as dictionary keys and resolved in the current language at render time
const URGENT: Partial<Record<SessionStatus, { reasonKey: MessageKey; color: string }>> = {
  awaiting_permission: { reasonKey: "notifications.awaitingPermission", color: "text-permission" },
  stalled: { reasonKey: "notifications.stalled", color: "text-stalled" },
  error: { reasonKey: "notifications.stoppedWithError", color: "text-error" },
};

/** Header bell: sessions that need attention and turns that finished while you weren't looking */
export function Notifications({ bar = false }: { bar?: boolean }) {
  const t = useT();
  const records = useStore((s) => s.records);
  // Primitive key so Notifications only re-renders when the set of question-waiting sessions changes, not on streaming updates
  const askingKey = useStore((s) => {
    let key = "";
    for (const id in s.sessions) {
      if (isAsking(s.sessions[id])) key += `${id}\0`;
    }
    return key;
  });
  const unread = useStore((s) => s.unread);
  const backgroundNotices = useStore((s) => s.backgroundNotices);
  const readAttention = useStore((s) => s.readAttention);
  const markNotificationsRead = useStore((s) => s.markNotificationsRead);
  const [open, setOpen] = useState(false);

  // When the app regains focus, mark notifications for sessions shown in panes as read
  useEffect(() => {
    const onFocus = () => {
      const s = useStore.getState();
      const shown = visibleSessions(s).flatMap((id): NotificationReadTarget[] =>
        id && s.unread[id] ? [{ kind: "turn", sessionId: id, at: s.unread[id].at }] : [],
      );
      s.markNotificationsRead(shown);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const items: Item[] = [];
  const allSessions = askingKey || backgroundNotices.length ? useStore.getState().sessions : null;
  for (const record of Object.values(records)) {
    if (!isListedRecord(record)) continue;
    const asking = !!allSessions && isAsking(allSessions[record.id]);
    const u = URGENT[record.status];
    // Read ones leave the list: they come back only if the session leaves this status and returns to it
    if (u && readAttention[record.id]?.status !== record.status) {
      items.push({
        id: record.id,
        title: record.title,
        status: record.status,
        asking,
        at: record.updated_at,
        urgent: true,
        read: false,
        target: { kind: "attention", sessionId: record.id, status: record.status, at: record.updated_at },
        reason: t(record.status === "awaiting_permission" && asking ? "notifications.awaitingAnswer" : u.reasonKey),
        color: u.color,
      });
    }
    if (unread[record.id]) {
      const r = unread[record.id];
      items.push({
        id: record.id,
        title: record.title,
        status: record.status,
        asking,
        at: r.at,
        urgent: false,
        read: false,
        target: { kind: "turn", sessionId: record.id, at: r.at },
        reason: r.error ? t("notifications.turnEndedWithError") : t("notifications.turnEnded"),
        color: r.error ? "text-error" : "text-muted-foreground",
      });
    }
  }
  if (backgroundNotices.length && allSessions) {
    for (const notice of backgroundNotices) {
      const record = records[notice.sessionId];
      const view = allSessions[notice.sessionId];
      if (!record || !view || !isListedRecord(record)) continue;
      const task = view.transcript.backgroundTasks.find((task) => task.id === notice.taskId);
      if (!task || !isBackgroundTaskOutcome(task.state)) continue;
      const { label, color, Icon } = taskOutcomePresentation(task.type, task.state);
      items.push({
        id: notice.sessionId,
        title: record.title,
        status: record.status,
        reason: t(label),
        color,
        at: notice.at,
        urgent: false,
        read: false,
        target: { kind: "background", sessionId: notice.sessionId, taskId: notice.taskId, at: notice.at },
        background: { id: task.id, Icon, detail: task.summary || task.description || task.name || task.id },
      });
    }
  }
  items.sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.at - a.at);
  const unreadItems = items.filter((i) => !i.read);
  const urgent = unreadItems.filter((i) => i.urgent).length;
  const label = urgent
    ? t("notifications.urgentLabel", { count: urgent })
    : unreadItems.length
      ? t("notifications.newLabel", { count: unreadItems.length })
      : t("notifications.title");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className={cn(
            "relative flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent",
            bar ? "h-5 w-6" : "size-7",
          )}
        >
          <Bell className={bar ? "size-3.5" : "size-4"} aria-hidden />
          {unreadItems.length > 0 && (
            <span
              aria-hidden
              className={cn(
                "absolute size-[7px] rounded-full border-2",
                bar ? "top-0.5 right-0.5 border-sidebar" : "top-1 right-1 border-background",
                urgent ? "bg-permission" : "bg-foreground",
              )}
            />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent inset="compact" align="end" sideOffset={6} className={cn("z-[58] flex max-h-96 w-80 flex-col gap-0.5 overflow-y-auto")}>
        <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">
          <span>{t("notifications.title")}</span>
          {unreadItems.length > 0 && (
            <button
              type="button"
              className="rounded-md px-2 py-1 hover:bg-accent hover:text-foreground"
              onClick={() => markNotificationsRead(unreadItems.map((item) => item.target))}
            >
              {t("notifications.markAllRead")}
            </button>
          )}
        </div>
        {items.length === 0 && <p className="px-2 pb-2 text-xs text-muted-foreground">{t("notifications.empty")}</p>}
        {items.map((i) => {
          const Icon = i.background?.Icon;
          return (
            <div
              key={JSON.stringify([i.target.kind, i.id, i.background?.id, i.at])}
              className="flex items-start rounded-md hover:bg-accent focus-within:bg-accent"
            >
              <button
                type="button"
                onClick={() => {
                  if (!i.read) markNotificationsRead([i.target]);
                  setOpen(false);
                  void useStore.getState().switchToSession(i.id);
                }}
                className="flex min-w-0 grow items-start gap-2.5 rounded-md px-2 py-1.5 text-left"
              >
                {Icon ? (
                  <Icon className={cn("mt-0.5 size-3.5 shrink-0", i.color)} aria-hidden />
                ) : (
                  <StatusIcon status={i.status} asking={i.asking} className="mt-0.5 size-3.5 shrink-0" />
                )}
                <span className="flex min-w-0 grow flex-col gap-0.5">
                  <span className="truncate">{i.title}</span>
                  <span className={cn("text-xs", i.color)}>{i.reason}</span>
                  {i.background && (
                    <span className="line-clamp-2 text-xs text-muted-foreground" title={i.background.detail}>
                      {i.background.detail}
                    </span>
                  )}
                </span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground tabular">{age(i.at)}</span>
              </button>
              {!i.read && (
                <button
                  type="button"
                  aria-label={t("notifications.markRead")}
                  title={t("notifications.markRead")}
                  className="m-0.5 flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-background hover:text-foreground"
                  onClick={() => markNotificationsRead([i.target])}
                >
                  <Check className="size-3.5" aria-hidden />
                </button>
              )}
            </div>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}
