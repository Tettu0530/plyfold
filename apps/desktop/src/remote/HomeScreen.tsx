import { Bell, CircleCheck, Inbox, MessagesSquare, Plus as PlusIcon, Search, Settings, X, type LucideIcon } from "lucide-react";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { useT, type MessageKey } from "@/i18n";
import { cn } from "@/lib/utils";
import { Ask } from "./Asks";
import type { Access, RemoteSession, Waiting } from "./feed";
import { go } from "./nav";
import type { usePush } from "./push";
import type { Failure } from "./send";
import { SettingsScreen } from "./SettingsScreen";
import { isAsking, isRunning, SessionRow } from "./status";
import { Empty, Heading, IconButton, Scroll, TopBar } from "./ui";

type Tab = "waiting" | "sessions" | "settings";

const TABS: { id: Tab; Icon: LucideIcon; label: MessageKey }[] = [
  { id: "waiting", Icon: Inbox, label: "remote.needsYou" },
  { id: "sessions", Icon: MessagesSquare, label: "remote.sessions" },
  { id: "settings", Icon: Settings, label: "remote.settings" },
];

export interface HomeProps {
  sessions: RemoteSession[] | null;
  waiting: Waiting[];
  access: Access;
  /** The session open beside the list */
  selected: string | null;
  attention: number;
  notifications: ReturnType<typeof usePush>;
  onFailure: (failure: Failure | null) => void;
}

export function HomeScreen(props: HomeProps) {
  const t = useT();
  const [tab, setTab] = useState<Tab>("waiting");
  const { sessions, access, attention } = props;
  return (
    <>
      <TopBar title={t(TABS.find((x) => x.id === tab)!.label)}>
        {tab !== "settings" && access === "operate" && <IconButton Icon={PlusIcon} label={t("remote.newSession")} onClick={() => go({ page: "new" })} />}
      </TopBar>
      {tab === "settings" ? (
        <SettingsScreen access={access} known={sessions !== null} notifications={props.notifications} />
      ) : !sessions ? (
        <Scroll>
          <Empty text={t("remote.connecting")} />
        </Scroll>
      ) : tab === "waiting" ? (
        <WaitingList {...props} sessions={sessions} />
      ) : (
        <SessionList {...props} sessions={sessions} />
      )}
      <nav className="flex shrink-0 border-t pb-[env(safe-area-inset-bottom)]">
        {TABS.map(({ id, Icon, label }) => (
          <button
            key={id}
            type="button"
            aria-current={tab === id ? "page" : undefined}
            onClick={() => setTab(id)}
            className={cn(
              "flex h-14 grow basis-0 flex-col items-center justify-center gap-1 text-xs",
              tab === id ? "text-foreground" : "text-muted-foreground",
            )}
          >
            <Icon className="size-5" aria-hidden />
            <span className="flex gap-1">
              {t(label)}
              {id === "waiting" && attention > 0 && <span className="text-permission tabular-nums">{attention}</span>}
            </span>
          </button>
        ))}
      </nav>
    </>
  );
}

const OFFERED = "plyfold.remote.pushOffered";

function WaitingList({ sessions, waiting, access, selected, notifications, onFailure }: HomeProps & { sessions: RemoteSession[] }) {
  const t = useT();
  const [offered, setOffered] = useState(() => localStorage.getItem(OFFERED) === "1");
  const byId = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const asked = waiting.flatMap((w) => {
    const session = byId.get(w.session_id);
    return session ? [{ w, session }] : [];
  });
  const stuck = sessions.filter((s) => s.status === "error" || s.status === "stalled");
  const working = sessions.filter((s) => s.status === "working" || s.status === "starting");
  const row = (s: RemoteSession) => <SessionRow key={s.id} session={s} asking={isAsking(s, waiting)} selected={s.id === selected} />;
  return (
    <Scroll className="pb-4">
      {notifications.push === "off" && !offered && (
        <section className="mx-4 mb-2 flex items-center gap-1 rounded-lg border pl-3">
          <Button variant="ghost" className="h-11 min-w-0 grow justify-start px-0" disabled={notifications.busy} onClick={() => void notifications.toggle()}>
            <Bell aria-hidden />
            <span className="truncate">{t("remote.notifyTurnOn")}</span>
          </Button>
          <IconButton
            Icon={X}
            label={t("remote.close")}
            className="text-muted-foreground"
            onClick={() => {
              localStorage.setItem(OFFERED, "1");
              setOffered(true);
            }}
          />
        </section>
      )}
      {asked.length === 0 && stuck.length === 0 && <Empty Icon={CircleCheck} text={t("remote.nothingWaiting")} />}
      <ul className="flex flex-col gap-3 px-4">
        {asked.map(({ w, session }) => (
          <li key={w.id} className="overflow-hidden rounded-lg border">
            <button
              type="button"
              onClick={() => go({ page: "session", session: session.id })}
              className="flex h-11 w-full items-center gap-2 border-b px-3 text-left text-xs text-muted-foreground active:bg-accent"
            >
              <span className="min-w-0 grow truncate">{session.title}</span>
              {session.folder && <span className="max-w-[40%] shrink-0 truncate">{session.folder}</span>}
            </button>
            <div className="remote-asks p-3">
              <Ask session={session} asked={w} operate={access === "operate"} onFailure={onFailure} />
            </div>
          </li>
        ))}
      </ul>
      {stuck.length > 0 && (
        <>
          <Heading>{t("remote.stuck")}</Heading>
          <ul>{stuck.map(row)}</ul>
        </>
      )}
      {working.length > 0 && (
        <>
          <Heading>{t("status.working")}</Heading>
          <ul>{working.map(row)}</ul>
        </>
      )}
    </Scroll>
  );
}

const PAGE = 40;
const DAY = 86_400_000;

type Section = { label: MessageKey; sessions: RemoteSession[] };

/** What runs now, then the rest by when it was last used */
export function sectionsOf(sessions: RemoteSession[], now = Date.now()): Section[] {
  const today = new Date(now).setHours(0, 0, 0, 0);
  const sections: (Section & { since: number })[] = [
    { label: "status.working", since: Infinity, sessions: [] },
    { label: "remote.today", since: today, sessions: [] },
    { label: "remote.yesterday", since: today - DAY, sessions: [] },
    { label: "remote.week", since: today - 7 * DAY, sessions: [] },
    { label: "remote.older", since: -Infinity, sessions: [] },
  ];
  for (const s of [...sessions].sort((a, b) => b.updated_at - a.updated_at))
    (isRunning(s.status) ? sections[0] : sections.find((x) => s.updated_at >= x.since)!).sessions.push(s);
  return sections.filter((x) => x.sessions.length > 0);
}

function SessionList({ sessions, waiting, selected }: HomeProps & { sessions: RemoteSession[] }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [folder, setFolder] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);
  // The folders used last come first
  const folders = useMemo(
    () => [...new Set([...sessions].sort((a, b) => b.updated_at - a.updated_at).flatMap((s) => (s.folder ? [s.folder] : [])))],
    [sessions],
  );
  const found = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return sessions.filter((s) => {
      const text = `${s.title} ${s.folder ?? ""} ${s.branch ?? ""}`.toLowerCase();
      return (!folder || s.folder === folder) && words.every((w) => text.includes(w));
    });
  }, [sessions, query, folder]);
  const sections = useMemo(() => sectionsOf(found), [found]);
  let left = shown;
  return (
    <Scroll className="pb-4">
      <div className="px-4 pb-2">
        <label className="flex h-11 items-center gap-2 rounded-lg border border-input px-3 focus-within:border-ring">
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("remote.search")}
            placeholder={t("remote.search")}
            className="h-full min-w-0 grow appearance-none bg-transparent outline-none"
          />
        </label>
      </div>
      {folders.length > 1 && (
        <div role="group" aria-label={t("remote.folder")} className="flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
          {[null, ...folders].map((f) => (
            <button
              key={f ?? ""}
              type="button"
              aria-pressed={folder === f}
              onClick={() => setFolder(f)}
              className={cn("h-9 max-w-48 shrink-0 truncate rounded-md border px-3 text-xs", folder === f ? "bg-accent" : "text-muted-foreground")}
            >
              {f ?? t("remote.all")}
            </button>
          ))}
        </div>
      )}
      {sections.length === 0 && <Empty text={t(sessions.length ? "remote.noResults" : "remote.noSessions")} />}
      {sections.map(({ label, sessions: all }) => {
        const visible = all.slice(0, Math.max(0, left));
        left -= visible.length;
        if (visible.length === 0) return null;
        return (
          <section key={label}>
            <Heading>{t(label)}</Heading>
            <ul>
              {visible.map((s) => (
                <SessionRow key={s.id} session={s} asking={isAsking(s, waiting)} selected={s.id === selected} />
              ))}
            </ul>
          </section>
        );
      })}
      {found.length > shown && (
        <button type="button" onClick={() => setShown((n) => n + PAGE)} className="h-12 w-full text-muted-foreground">
          {t("remote.more")}
        </button>
      )}
    </Scroll>
  );
}
