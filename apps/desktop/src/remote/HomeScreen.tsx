import { Bell, ChevronRight, Inbox, MessagesSquare, Pin, Plus as PlusIcon, Search, Settings, X, type LucideIcon } from "lucide-react";
import { useMemo, useState } from "react";

import { AgentLogo } from "@/components/agentLogo";
import { StatusIcon } from "@/components/status";
import { Button } from "@/components/ui/button";
import { useT, type MessageKey } from "@/i18n";
import { cn } from "@/lib/utils";
import { CHAT_GROUP, groupsOf, pinnedOf } from "@/state/sidebarOrder";
import { Ask } from "./Asks";
import type { Access, Arrangement, RemoteSession, RemoteWorkflow, Waiting } from "./feed";
import { go } from "./nav";
import type { usePush } from "./push";
import type { Failure } from "./send";
import { SettingsScreen } from "./SettingsScreen";
import { isAsking, SessionRow } from "./status";
import { Empty, Heading, IconButton, Scroll, TopBar } from "./ui";
import { WorkflowAsk } from "./Workflows";

type Tab = "waiting" | "sessions" | "settings";

const TABS: { id: Tab; Icon: LucideIcon; label: MessageKey }[] = [
  { id: "waiting", Icon: Inbox, label: "remote.needsYou" },
  { id: "sessions", Icon: MessagesSquare, label: "remote.sessions" },
  { id: "settings", Icon: Settings, label: "remote.settings" },
];

export interface HomeProps {
  sessions: RemoteSession[] | null;
  waiting: Waiting[];
  /** Workflows that wait for the person */
  asking: RemoteWorkflow[];
  arrangement: Arrangement;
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
      <nav className="flex shrink-0 gap-1 border-t px-2 pt-1 pb-[calc(env(safe-area-inset-bottom)+0.25rem)]">
        {TABS.map(({ id, Icon, label }) => (
          <button
            key={id}
            type="button"
            aria-current={tab === id ? "page" : undefined}
            onClick={() => setTab(id)}
            className={cn(
              "flex h-11 min-w-0 grow basis-0 flex-col items-center justify-center gap-0.5 rounded-lg text-xs",
              tab === id ? "bg-accent text-foreground" : "text-muted-foreground",
            )}
          >
            <Icon className="size-4" aria-hidden />
            <span className="flex max-w-full gap-1">
              <span className="truncate">{t(label)}</span>
              {id === "waiting" && attention > 0 && <span className="font-mono text-permission tabular">{attention}</span>}
            </span>
          </button>
        ))}
      </nav>
    </>
  );
}

const OFFERED = "plyfold.remote.pushOffered";

/** Whose question it is, above the question. Opens the session */
function From({ session, asking }: { session: RemoteSession; asking: boolean }) {
  return (
    <button
      type="button"
      onClick={() => go({ page: "session", session: session.id })}
      className="flex min-h-9 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs text-muted-foreground active:bg-accent"
    >
      <StatusIcon status="awaiting_permission" asking={asking} className="size-3 text-permission" />
      <AgentLogo agent={session.agent} className="size-3" />
      <span className="min-w-0 grow truncate">{session.title}</span>
      <ChevronRight className="size-3.5 shrink-0" aria-hidden />
    </button>
  );
}

function WaitingList({ sessions, waiting, asking, access, selected, notifications, onFailure }: HomeProps & { sessions: RemoteSession[] }) {
  const t = useT();
  const [offered, setOffered] = useState(() => localStorage.getItem(OFFERED) === "1");
  const byId = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const answering = { operate: access === "operate", onFailure };
  const asks = [
    ...waiting.map((w) => ({ id: w.id, from: w.session_id, question: w.kind === "question", w })),
    ...asking.map((flow) => ({ id: flow.id, from: flow.session_id, question: !!flow.question, flow })),
  ].flatMap((a) => {
    const session = byId.get(a.from);
    return session ? [{ ...a, session }] : [];
  });
  const stuck = sessions.filter((s) => s.status === "error" || s.status === "stalled");
  const working = sessions.filter((s) => s.status === "working" || s.status === "starting");
  const row = (s: RemoteSession) => <SessionRow key={s.id} session={s} asking={isAsking(s, waiting)} selected={s.id === selected} repo />;
  return (
    <Scroll className="px-2 pb-4">
      {notifications.push === "off" && !offered && (
        <section className="mb-2 flex items-center gap-1 rounded-lg border bg-card pl-2">
          <Button
            variant="ghost"
            className="h-10 min-w-0 grow justify-start px-0 text-xs hover:bg-transparent"
            disabled={notifications.busy}
            onClick={() => void notifications.toggle()}
          >
            <Bell aria-hidden />
            <span className="truncate">{t("remote.notifyTurnOn")}</span>
          </Button>
          <IconButton
            Icon={X}
            label={t("remote.close")}
            onClick={() => {
              localStorage.setItem(OFFERED, "1");
              setOffered(true);
            }}
          />
        </section>
      )}
      {asks.length === 0 && stuck.length === 0 && <p className="px-2 py-3 text-xs text-muted-foreground">{t("remote.nothingWaiting")}</p>}
      <ul className="flex flex-col gap-3">
        {asks.map((a) => (
          <li key={a.id} className="remote-asks flex flex-col gap-1">
            <From session={a.session} asking={a.question} />
            {"w" in a ? <Ask agent={a.session.agent} asked={a.w} {...answering} /> : <WorkflowAsk workflow={a.flow} {...answering} />}
          </li>
        ))}
      </ul>
      {stuck.length > 0 && (
        <section>
          <Heading>{t("remote.stuck")}</Heading>
          {stuck.map(row)}
        </section>
      )}
      {working.length > 0 && (
        <section>
          <Heading>{t("status.working")}</Heading>
          {working.map(row)}
        </section>
      )}
    </Scroll>
  );
}

const PAGE = 30;
const FOLDED = "plyfold.remote.folded";

function savedFolded(): string[] {
  try {
    return JSON.parse(localStorage.getItem(FOLDED) ?? "[]") as string[];
  } catch {
    return [];
  }
}

/** The sessions as the window's sidebar lists them. A delegated one is reached from the session that started it */
export function listed(sessions: RemoteSession[]): RemoteSession[] {
  const ids = new Set(sessions.map((s) => s.id));
  return sessions.filter((s) => !s.delegate_of || !ids.has(s.delegate_of));
}

function SessionList({ sessions, waiting, asking, arrangement, selected }: HomeProps & { sessions: RemoteSession[] }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [folded, setFolded] = useState(savedFolded);
  const found = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return listed(sessions);
    return sessions.filter((s) => {
      const text = `${s.title} ${s.folder ?? ""} ${s.branch ?? ""}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }, [sessions, query]);
  const pinned = useMemo(() => pinnedOf(found), [found]);
  const groups = useMemo(() => groupsOf(found, arrangement.sort, arrangement.order), [found, arrangement]);
  const toggle = (key: string) => {
    const next = folded.includes(key) ? folded.filter((k) => k !== key) : [...folded, key];
    setFolded(next);
    localStorage.setItem(FOLDED, JSON.stringify(next));
  };
  const allowing = useMemo(() => new Set(asking.map((w) => w.session_id)), [asking]);
  const row = (repo: boolean) => (s: RemoteSession) => (
    <SessionRow
      key={s.id}
      session={allowing.has(s.id) ? { ...s, status: "awaiting_permission" } : s}
      asking={isAsking(s, waiting)}
      selected={s.id === selected}
      repo={repo}
    />
  );
  return (
    <Scroll className="px-2 pb-4">
      <label className="mb-1 flex h-10 items-center gap-2 rounded-lg border border-input px-2.5 focus-within:border-ring">
        <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label={t("remote.search")}
          placeholder={t("remote.search")}
          className="h-full min-w-0 grow appearance-none bg-transparent outline-none placeholder:text-muted-foreground"
        />
      </label>
      {found.length === 0 && <p className="px-2 py-3 text-xs text-muted-foreground">{t(sessions.length ? "remote.noResults" : "remote.noSessions")}</p>}
      {pinned.length > 0 && (
        <section>
          <Heading>
            <Pin className="mr-1.5 size-3" aria-hidden />
            {t("sidebar.pinned")}
          </Heading>
          {pinned.map(row(true))}
        </section>
      )}
      {groups.map(([key, inside]) => (
        <Group
          key={key}
          name={key === CHAT_GROUP ? arrangement.chat_name || t("sidebar.conversations") : (inside[0].folder ?? "")}
          count={inside.length}
          // What was searched for is shown wherever it is
          open={!!query.trim() || !folded.includes(key)}
          onToggle={() => toggle(key)}
          sessions={inside}
          row={row(false)}
        />
      ))}
    </Scroll>
  );
}

function Group({
  name,
  count,
  open,
  onToggle,
  sessions,
  row,
}: {
  name: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  sessions: RemoteSession[];
  row: (s: RemoteSession) => React.ReactNode;
}) {
  const t = useT();
  const [shown, setShown] = useState(PAGE);
  return (
    <section>
      <h2>
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex h-9 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-xs text-muted-foreground active:bg-accent"
        >
          <ChevronRight className={cn("size-3 shrink-0", open && "rotate-90")} aria-hidden />
          <span className="min-w-0 truncate">{name}</span>
          <span className="ml-auto font-mono tabular">{count}</span>
        </button>
      </h2>
      {open && sessions.slice(0, shown).map(row)}
      {open && sessions.length > shown && (
        <button type="button" onClick={() => setShown((n) => n + PAGE)} className="h-10 w-full rounded-md text-xs text-muted-foreground active:bg-accent">
          {t("remote.more")}
        </button>
      )}
    </section>
  );
}
