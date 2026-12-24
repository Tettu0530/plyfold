import {
  Bell,
  BellOff,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleQuestionMark,
  CircleX,
  Hourglass,
  Inbox,
  LoaderCircle,
  MessagesSquare,
  Plus,
  PowerOff,
  Shield,
  WifiOff,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { useT, type MessageKey } from "@/i18n";
import { age } from "@/lib/format";
import type { SessionStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Conversation } from "./Conversation";
import { useFeed, type RemoteSession, type Waiting } from "./feed";
import { NewSession } from "./NewSession";
import { Pair } from "./Pair";
import { useBadge, useOnScreen, usePush } from "./push";

/** The open conversation lives in the address, so the phone's back gesture closes it */
function useOpenSession(): string | null {
  const read = () => decodeURIComponent(location.hash.slice(1)) || null;
  const [open, setOpen] = useState(read);
  useEffect(() => {
    const changed = () => setOpen(read());
    // A tapped notification, when the page was already open
    const told = (e: MessageEvent<{ open?: string }>) => {
      if (e.data.open) openSession(e.data.open);
    };
    window.addEventListener("hashchange", changed);
    navigator.serviceWorker?.addEventListener("message", told);
    return () => {
      window.removeEventListener("hashchange", changed);
      navigator.serviceWorker?.removeEventListener("message", told);
    };
  }, []);
  return open;
}

/** The address of the page that starts a session */
const NEW = "new";

const openSession = (id: string) => (location.hash = encodeURIComponent(id));

export function RemoteApp() {
  const t = useT();
  const open = useOpenSession();
  const { phase, access, sessions, waiting, log, reconnect } = useFeed(open === NEW ? null : open);
  // The list may not have it yet when its page opens
  const [started, setStarted] = useState<string | null>(null);
  const [tab, setTab] = useState<"waiting" | "sessions">("waiting");
  const current = sessions?.find((s) => s.id === open) ?? null;
  const attention = useMemo(() => needsYou(sessions ?? [], waiting), [sessions, waiting]);

  const notifications = usePush(phase === "live");
  useOnScreen(phase === "live");
  useBadge(sessions && attention.length);

  if (phase === "unpaired") return <Pair onPaired={reconnect} />;
  if (phase === "unapproved") return <Unapproved />;
  return (
    <div className="remote-screen flex flex-col bg-background pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] text-sm text-foreground">
      {phase === "offline" && (
        <p role="status" className="flex shrink-0 items-center justify-center gap-2 bg-muted px-4 py-2 text-xs">
          <WifiOff className="size-4" aria-hidden />
          {t("remote.offline")}
        </p>
      )}
      {open === NEW ? (
        <>
          <header className="flex h-12 shrink-0 items-center gap-1 border-b pr-4">
            <button type="button" aria-label={t("remote.back")} onClick={() => (location.hash = "")} className="grid size-12 place-items-center">
              <ChevronLeft className="size-5" aria-hidden />
            </button>
            <h1 className="min-w-0 grow truncate font-medium">{t("remote.newSession")}</h1>
          </header>
          {access === "operate" ? (
            // Back from the new session goes to the list, not to this form
            <NewSession
              onStarted={(id) => {
                setStarted(id);
                location.replace(`#${encodeURIComponent(id)}`);
              }}
            />
          ) : (
            <Empty text={t(sessions ? "remote.viewing" : "remote.connecting")} />
          )}
        </>
      ) : open ? (
        <>
          <header className="flex h-12 shrink-0 items-center gap-1 border-b pr-4">
            <button type="button" aria-label={t("remote.back")} onClick={() => (location.hash = "")} className="grid size-12 place-items-center">
              <ChevronLeft className="size-5" aria-hidden />
            </button>
            <h1 className="min-w-0 grow truncate font-medium">{current?.title ?? ""}</h1>
            {current && <Status session={current} waiting={waiting} />}
          </header>
          {!current ? (
            <Empty text={t(sessions && open !== started ? "remote.gone" : "remote.connecting")} />
          ) : (
            <Conversation key={open} session={current} log={log} waiting={waiting.filter((w) => w.session_id === open)} operate={access === "operate"} />
          )}
        </>
      ) : (
        <>
          <header className="flex h-12 shrink-0 items-center pl-4">
            <h1 className="grow text-base font-medium">{t(tab === "waiting" ? "remote.needsYou" : "remote.sessions")}</h1>
            {tab === "sessions" && access === "operate" && (
              <button type="button" aria-label={t("remote.newSession")} onClick={() => openSession(NEW)} className="grid size-12 place-items-center">
                <Plus className="size-5" aria-hidden />
              </button>
            )}
            {notifications.push === "on" && (
              <button
                type="button"
                aria-label={t("remote.notifyTurnOff")}
                disabled={notifications.busy}
                onClick={() => void notifications.toggle()}
                className="grid size-12 place-items-center text-muted-foreground"
              >
                <Bell className="size-5" aria-hidden />
              </button>
            )}
          </header>
          <main className="min-h-0 grow overflow-y-auto overscroll-contain">
            {/* A pixel taller than the screen, so a short list still moves under the finger and springs back */}
            <div className="min-h-[calc(100%+1px)]">
              {tab === "waiting" && sessions && <Notifications {...notifications} />}
              {!sessions ? (
                <Empty text={t("remote.connecting")} />
              ) : tab === "waiting" ? (
                attention.length === 0 ? (
                  <Empty text={t("remote.nothingWaiting")} />
                ) : (
                  <ul>
                    {attention.map(({ session, title }) => (
                      <Row key={session.id} session={session} waiting={waiting} detail={title} />
                    ))}
                  </ul>
                )
              ) : sessions.length === 0 ? (
                <Empty text={t("remote.noSessions")} />
              ) : (
                <SessionList sessions={sessions} waiting={waiting} />
              )}
            </div>
          </main>
          <nav className="flex shrink-0 border-t pb-[env(safe-area-inset-bottom)]">
            <Tab Icon={Inbox} label={t("remote.needsYou")} count={attention.length} on={tab === "waiting"} onClick={() => setTab("waiting")} />
            <Tab Icon={MessagesSquare} label={t("remote.sessions")} on={tab === "sessions"} onClick={() => setTab("sessions")} />
          </nav>
        </>
      )}
    </div>
  );
}

/** Offers notifications until they are on */
function Notifications({ push, busy, failed, toggle }: ReturnType<typeof usePush>) {
  const t = useT();
  if (push !== "off" && push !== "blocked" && !failed) return null;
  return (
    <section className="flex flex-col items-start gap-3 border-b px-4 py-4">
      <p className="flex items-center gap-2 font-medium">
        <BellOff className="size-4 text-muted-foreground" aria-hidden />
        {t("remote.notifyOff")}
      </p>
      <p className="text-xs leading-relaxed text-muted-foreground">{t(push === "blocked" ? "remote.notifyBlocked" : "remote.notifyHint")}</p>
      {push === "off" && (
        <Button variant="outline" className="h-11" disabled={busy} onClick={() => void toggle()}>
          <Bell aria-hidden />
          {t("remote.notifyTurnOn")}
        </Button>
      )}
      {failed && (
        <p role="alert" className="text-xs text-error">
          {t("remote.notifyFailed")}
        </p>
      )}
    </section>
  );
}

function Unapproved() {
  const t = useT();
  return (
    <div className="remote-screen flex flex-col gap-4 bg-background px-6 text-sm text-foreground">
      <h1 className="pt-8 text-base font-medium">{t("remote.unapproved")}</h1>
      <p role="status" className="leading-relaxed text-muted-foreground">
        {t("remote.unapprovedHint")}
      </p>
    </div>
  );
}

/** Sessions that cannot go on without the person, each with what it asks */
function needsYou(sessions: RemoteSession[], waiting: Waiting[]) {
  return sessions.flatMap((session) => {
    const asked = waiting.find((w) => w.session_id === session.id);
    if (asked) return [{ session, title: asked.title }];
    return session.status === "error" || session.status === "stalled" ? [{ session, title: "" }] : [];
  });
}

const PAGE = 40;

function SessionList({ sessions, waiting }: { sessions: RemoteSession[]; waiting: Waiting[] }) {
  const t = useT();
  const [shown, setShown] = useState(PAGE);
  const recent = useMemo(() => [...sessions].sort((a, b) => b.updated_at - a.updated_at), [sessions]);
  return (
    <>
      <ul>
        {recent.slice(0, shown).map((s) => (
          <Row key={s.id} session={s} waiting={waiting} />
        ))}
      </ul>
      {recent.length > shown && (
        <button type="button" onClick={() => setShown((n) => n + PAGE)} className="h-12 w-full text-muted-foreground">
          {t("remote.more")}
        </button>
      )}
    </>
  );
}

function Row({ session, waiting, detail }: { session: RemoteSession; waiting: Waiting[]; detail?: string }) {
  return (
    <li className="border-b">
      <button type="button" onClick={() => openSession(session.id)} className="flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left active:bg-accent">
        <span className="flex min-w-0 grow flex-col gap-1">
          <span className="truncate font-medium">{session.title}</span>
          {detail && <span className="line-clamp-2 text-xs break-all text-muted-foreground">{detail}</span>}
          <span className="flex items-center gap-3 text-xs text-muted-foreground">
            <Status session={session} waiting={waiting} />
            {session.folder && <span className="truncate">{session.folder}</span>}
            <span className="ml-auto shrink-0 tabular-nums">{age(session.updated_at)}</span>
          </span>
        </span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </button>
    </li>
  );
}

function Tab({ Icon, label, count = 0, on, onClick }: { Icon: LucideIcon; label: string; count?: number; on: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-current={on ? "page" : undefined}
      onClick={onClick}
      className={cn("flex h-14 grow basis-0 flex-col items-center justify-center gap-1 text-xs", on ? "text-foreground" : "text-muted-foreground")}
    >
      <Icon className="size-5" aria-hidden />
      <span className="flex gap-1">
        {label}
        {count > 0 && <span className="text-permission tabular-nums">{count}</span>}
      </span>
    </button>
  );
}

export function Empty({ text }: { text: string }) {
  return <p className="px-4 py-8 text-muted-foreground">{text}</p>;
}

const STATUS: Record<SessionStatus, { Icon: LucideIcon; label: MessageKey; color: string; spin?: boolean }> = {
  starting: { Icon: LoaderCircle, label: "status.starting", color: "text-muted-foreground", spin: true },
  working: { Icon: LoaderCircle, label: "status.working", color: "text-working", spin: true },
  awaiting_permission: { Icon: Shield, label: "status.awaitingPermission", color: "text-permission" },
  stalled: { Icon: Hourglass, label: "status.stalled", color: "text-stalled" },
  error: { Icon: CircleX, label: "status.error", color: "text-error" },
  idle: { Icon: Circle, label: "status.idle", color: "text-muted-foreground" },
  suspended: { Icon: Circle, label: "status.idle", color: "text-muted-foreground" },
  closed: { Icon: PowerOff, label: "status.closed", color: "text-muted-foreground" },
};

function Status({ session, waiting }: { session: RemoteSession; waiting: Waiting[] }) {
  const t = useT();
  const asking = session.status === "awaiting_permission" && waiting.some((w) => w.session_id === session.id && w.kind === "question");
  const { Icon, label, color, spin } = asking
    ? { Icon: CircleQuestionMark, label: "status.awaitingAnswer" as const, color: "text-permission", spin: false }
    : STATUS[session.status];
  return (
    <span className={cn("flex shrink-0 items-center gap-1.5 text-xs", color)}>
      <Icon className={cn("size-3.5", spin && "animate-spin motion-reduce:animate-none")} aria-hidden />
      {t(label)}
    </span>
  );
}
