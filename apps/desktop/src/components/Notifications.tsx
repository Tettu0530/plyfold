import { Bell, Check, CircleCheck, CircleX, type LucideIcon, MessageSquare, Monitor, Smartphone } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { POPOVER_FIT, Popover, PopoverContent, PopoverList, PopoverTrigger } from "@/components/ui/popover";
import { useT, type MessageKey } from "@/i18n";
import { age } from "@/lib/format";
import { prNewsText } from "@/lib/prNews";
import type { SessionStatus, WaitingDevice } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore, visibleSessions, isAsking, isListedRecord, type NotificationReadTarget } from "@/state/store";
import { answerDevice, linkOutcomeSeen, useLinks } from "@/state/store/links";
import { isBackgroundTaskOutcome } from "@/state/transcript";
import { StatusIcon, taskOutcomePresentation } from "./icons";

interface Item {
  id: string;
  title: string;
  status: SessionStatus;
  asking?: boolean;
  /** What it is about, when that is not the session itself: a background task, its PR */
  about?: { id: string; Icon: LucideIcon; detail: string };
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
  // Decoupled from streaming updates: only changes when a session's permissions or forms change
  const pending = useStore((s) => s.pending);
  const unread = useStore((s) => s.unread);
  const backgroundNotices = useStore((s) => s.backgroundNotices);
  const prNotices = useStore((s) => s.prNotices);
  const readAttention = useStore((s) => s.readAttention);
  const markNotificationsRead = useStore((s) => s.markNotificationsRead);
  const waiting = useLinks((l) => l.waiting);
  const outcomes = useLinks((l) => l.outcomes);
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
  const allSessions = backgroundNotices.length ? useStore.getState().sessions : null;
  for (const record of Object.values(records)) {
    if (!isListedRecord(record)) continue;
    const asking = isAsking(pending[record.id]);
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
        about: { id: task.id, Icon, detail: task.summary || task.description || task.name || task.id },
      });
    }
  }
  for (const { sessionId, news, number, title, at } of prNotices) {
    const record = records[sessionId];
    if (!record || !isListedRecord(record)) continue;
    const Icon = news.about === "review" ? MessageSquare : news.passed ? CircleCheck : CircleX;
    items.push({
      id: sessionId,
      title: record.title,
      status: record.status,
      reason: prNewsText(t, number, news),
      color: news.about === "review" ? "text-muted-foreground" : news.passed ? "text-working" : "text-error",
      at,
      urgent: false,
      read: false,
      target: { kind: "pr", sessionId, about: news.about, at },
      about: { id: news.about, Icon, detail: title },
    });
  }
  items.sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.at - a.at);
  const unreadItems = items.filter((i) => !i.read);
  const urgent = unreadItems.filter((i) => i.urgent).length;
  const devices = waiting.length + outcomes.length;
  const label =
    urgent && !devices
      ? t("notifications.urgentLabel", { count: urgent })
      : unreadItems.length + devices
        ? t("notifications.newLabel", { count: unreadItems.length + devices })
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
          {unreadItems.length + devices > 0 && (
            <span
              aria-hidden
              className={cn(
                "absolute size-[7px] rounded-full border-2",
                bar ? "top-0.5 right-0.5 border-sidebar" : "top-1 right-1 border-background",
                urgent || waiting.length ? "bg-permission" : "bg-foreground",
              )}
            />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        inset="compact"
        align="end"
        sideOffset={6}
        className={cn(POPOVER_FIT, "z-[58] max-h-[min(24rem,var(--radix-popover-content-available-height))] w-80 gap-0.5")}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-2 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">
          <span>{t("notifications.title")}</span>
          {unreadItems.length + outcomes.length > 0 && (
            <button
              type="button"
              className="rounded-md px-2 py-1 hover:bg-accent hover:text-foreground"
              onClick={() => {
                markNotificationsRead(unreadItems.map((item) => item.target));
                outcomes.forEach((o) => linkOutcomeSeen(o.id));
              }}
            >
              {t("notifications.markAllRead")}
            </button>
          )}
        </div>
        <PopoverList className="flex flex-col gap-0.5">
          {waiting.map((d) => (
            <DeviceRequest key={d.id} device={d} />
          ))}
          {outcomes.map((o) => (
            <div key={o.id} className="flex items-start rounded-md">
              <div className="flex min-w-0 grow items-start gap-2.5 px-2 py-1.5">
                <Monitor className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 grow">{t(o.linked ? "remote.pcDone" : "remote.pcRefusedThere", { name: o.name })}</span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground tabular">{age(o.at)}</span>
              </div>
              <button
                type="button"
                aria-label={t("notifications.markRead")}
                title={t("notifications.markRead")}
                className="m-0.5 flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-background hover:text-foreground"
                onClick={() => linkOutcomeSeen(o.id)}
              >
                <Check className="size-3.5" aria-hidden />
              </button>
            </div>
          ))}
          {items.length + devices === 0 && <p className="px-2 pb-2 text-xs text-muted-foreground">{t("notifications.empty")}</p>}
          {items.map((i) => {
            const Icon = i.about?.Icon;
            return (
              <div
                key={JSON.stringify([i.target.kind, i.id, i.about?.id, i.at])}
                className="flex items-start rounded-md hover:bg-accent focus-within:bg-accent"
              >
                <button
                  type="button"
                  onClick={() => {
                    if (!i.read) markNotificationsRead([i.target]);
                    setOpen(false);
                    // Its failures and comments are listed there
                    void useStore
                      .getState()
                      .switchToSession(i.id)
                      .then(() => i.target.kind === "pr" && useStore.getState().openDiff(i.id, "git"));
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
                    {i.about && (
                      <span className="line-clamp-2 text-xs text-muted-foreground" title={i.about.detail}>
                        {i.about.detail}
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
        </PopoverList>
      </PopoverContent>
    </Popover>
  );
}

/** A phone or computer that entered the code: answered right here */
function DeviceRequest({ device }: { device: WaitingDevice }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const Icon = device.computer ? Monitor : Smartphone;
  const answer = (approve: boolean) => {
    setBusy(true);
    answerDevice(device, approve).catch((e) => {
      setError(String(e));
      setBusy(false);
    });
  };
  return (
    <div className="flex items-start gap-2.5 px-2 py-1.5">
      <Icon className="mt-0.5 size-3.5 shrink-0 text-permission" aria-hidden />
      <div className="flex min-w-0 grow flex-col gap-1.5">
        <span>{t(device.computer ? "remote.pcAsks" : "remote.phoneAsks", { name: device.name })}</span>
        <span className="text-xs leading-relaxed text-muted-foreground">{t(device.computer ? "remote.pcApproveComputer" : "remote.phoneApprove")}</span>
        {error && (
          <span role="alert" className="text-xs text-error">
            {error}
          </span>
        )}
        <div className="flex gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => answer(true)}>
            <Check aria-hidden />
            {t("remote.approve")}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => answer(false)}>
            {t("remote.refuse")}
          </Button>
        </div>
      </div>
      <span className="shrink-0 font-mono text-xs text-muted-foreground tabular">{age(device.created_at)}</span>
    </div>
  );
}
