import {
  Bell,
  ChevronRight,
  ChevronsUpDown,
  Gauge,
  House,
  MessagesSquare,
  Monitor,
  Pin,
  PinOff,
  Plus as PlusIcon,
  Settings,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import { createContext, memo, useContext, useMemo, useRef, useState } from "react";

import { AgentLogo, Spinner } from "@/components/agentLogo";
import { StatusIcon } from "@/components/status";
import { Button } from "@/components/ui/button";
import { useT, type MessageKey } from "@/i18n";
import { cn } from "@/lib/utils";
import { CHAT_GROUP, groupsOf, pinnedOf } from "@/state/sidebarOrder";
import { Ask } from "./Asks";
import { computerName, show, useGo, type Computer } from "./computers";
import { type FeedSummary, operates, type RemoteSession } from "./feed";
import { About, ManageSheet, useManage, useManages, type Managing } from "./manage";
import { go } from "./nav";
import type { usePush } from "./push";
import { SettingsScreen, stateOf } from "./SettingsScreen";
import { isAsking, isRunning, SessionRow } from "./status";
import { Swipe } from "./Swipe";
import { Empty, Heading, IconButton, Loading, Scroll, SearchField, Sheet, SheetRow } from "./ui";
import { WorkflowAsk } from "./Workflows";

type Tab = "home" | "sessions" | "settings";

const TABS: { id: Tab; Icon: LucideIcon; label: MessageKey }[] = [
  { id: "home", Icon: House, label: "sidebar.home" },
  { id: "sessions", Icon: MessagesSquare, label: "remote.sessions" },
  { id: "settings", Icon: Settings, label: "remote.settings" },
];

const TAB = "plyfold.remote.tab";
/** The page may be loaded anew at any time: a phone drops one it has not shown for a while */
const savedTab = () => TABS.find((x) => x.id === sessionStorage.getItem(TAB))?.id ?? "home";

export interface HomeProps {
  computers: Computer[];
  /** What each computer sent, by its id */
  feeds: Record<string, FeedSummary>;
  /** The computer whose sessions are listed */
  shown: string;
  /** The session open beside the list */
  selected: string | null;
  attention: number;
  notifications: ReturnType<typeof usePush>;
}

export const HomeScreen = memo(function HomeScreen(props: HomeProps) {
  const t = useT();
  const [tab, setTab] = useState(savedTab);
  // Each stays where it was scrolled to once it has been open
  const [visited, setVisited] = useState<Tab[]>([tab]);
  const pages = useRef<Partial<Record<Tab, HTMLDivElement | null>>>({});
  const { computers, feeds, shown, attention, notifications } = props;
  const feed = feeds[shown];
  const press = (id: Tab) => {
    if (id === tab) {
      pages.current[id]?.querySelector("main")?.scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      return;
    }
    sessionStorage.setItem(TAB, id);
    setTab(id);
    setVisited((all) => (all.includes(id) ? all : [...all, id]));
  };
  return (
    <>
      <div className="relative min-h-0 grow">
        {visited.map((id) => (
          <div
            key={id}
            ref={(el) => void (pages.current[id] = el)}
            className={cn("absolute inset-0 flex flex-col", id !== tab && "invisible")}
            inert={id !== tab}
          >
            {id === "settings" ? (
              <>
                <Title text={t("remote.settings")} />
                <SettingsScreen computers={computers} feeds={feeds} notifications={notifications} />
              </>
            ) : id === "home" ? (
              <Overview {...props} />
            ) : (
              <AllSessions key={shown} {...props} feed={feed} />
            )}
          </div>
        ))}
        {tab !== "settings" && operates(feed?.access) && !feed?.stale && (
          <Button
            aria-label={t("remote.newSession")}
            onClick={() => go({ page: "new", computer: shown })}
            className="absolute right-4 bottom-4 size-13 rounded-xl shadow-md"
          >
            <PlusIcon className="size-6" aria-hidden />
          </Button>
        )}
      </div>
      <nav className="flex shrink-0 border-t bg-sidebar px-2 pb-[max(env(safe-area-inset-bottom),0.25rem)]">
        {TABS.map(({ id, Icon, label }) => (
          <button
            key={id}
            type="button"
            aria-current={tab === id ? "page" : undefined}
            onClick={() => press(id)}
            className={cn(
              "flex h-13 min-w-0 grow basis-0 flex-col items-center justify-center gap-1 text-[11px] leading-none",
              tab === id ? "text-foreground" : "text-muted-foreground",
            )}
          >
            <span className="relative">
              <Icon className="size-[22px]" strokeWidth={tab === id ? 2.25 : 1.75} aria-hidden />
              {id === "home" && attention > 0 && (
                <span className="absolute -top-1 left-4 grid h-4 min-w-4 place-items-center rounded-lg bg-permission px-1 font-mono text-[10px] font-semibold text-background tabular">
                  {attention}
                  <span className="sr-only"> {t("remote.needsYou")}</span>
                </span>
              )}
            </span>
            <span className="max-w-full truncate">{t(label)}</span>
          </button>
        ))}
      </nav>
    </>
  );
});

/** The top of a tab. `on`: what its name opens */
function Title({ text, busy = false, on, children }: { text: string; busy?: boolean; on?: () => void; children?: React.ReactNode }) {
  const t = useT();
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 pr-1.5 pl-4">
      <h1 className="flex min-w-0 text-lg font-semibold">
        {on ? (
          <button
            type="button"
            aria-label={`${t("remote.switchComputer")}: ${text}`}
            onClick={on}
            className="-ml-1.5 flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 active:bg-accent"
          >
            <span className="truncate">{text}</span>
            <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        ) : (
          <span className="truncate">{text}</span>
        )}
      </h1>
      {busy && <Spinner className="size-4 shrink-0 text-muted-foreground" aria-label={t("remote.connecting")} />}
      <span className="grow" />
      {children}
    </header>
  );
}

/** Why a computer's sessions are not here */
function NotYet({ computer, feed }: { computer: string; feed: FeedSummary | undefined }) {
  const t = useT();
  const phase = feed?.phase ?? "connecting";
  if (phase === "connecting" || phase === "live") return <Loading />;
  return (
    <Empty text={t(phase === "unapproved" ? "remote.unapprovedHint" : phase === "unpaired" ? "remote.pairAgain" : `remote.${phase}`)}>
      {phase === "unpaired" && (
        <Button variant="outline" className="h-11 px-4 text-sm" onClick={() => go({ page: "pair", computer })}>
          {t("remote.pair")}
        </Button>
      )}
    </Empty>
  );
}

const Manage = createContext<(next: Managing) => void>(() => {});

/** A part of a list about one computer. The rows in it can be pulled and held */
function Part({ computer, feed, children }: { computer: string; feed: FeedSummary | undefined; children: React.ReactNode }) {
  const [managing, setManaging] = useState<Managing | null>(null);
  return (
    <About computer={computer} feed={feed}>
      <Manage value={setManaging}>{children}</Manage>
      <ManageSheet managing={managing} onChange={setManaging} />
    </About>
  );
}

function Item(props: { session: RemoteSession; asking: boolean; selected: boolean; repo?: boolean }) {
  const t = useT();
  const manage = useContext(Manage);
  const { pin, trash } = useManage();
  const { session } = props;
  if (!useManages()) return <SessionRow {...props} />;
  return (
    <Swipe
      onHold={() => manage({ session, step: "menu" })}
      actions={[
        {
          Icon: session.pinned_at ? PinOff : Pin,
          label: t(session.pinned_at ? "sessionMenu.unpin" : "sessionMenu.pin"),
          run: () => pin(session),
        },
        {
          Icon: Trash2,
          label: t("sessionMenu.delete"),
          short: t("sidebar.trash"),
          danger: true,
          run: () => (isRunning(session.status) ? manage({ session, step: "trash" }) : void trash(session)),
        },
      ]}
    >
      <SessionRow {...props} />
    </Swipe>
  );
}

const OFFERED = "plyfold.remote.pushOffered";

/** Whose question it is, above the question. Opens the session */
function From({ session, asking }: { session: RemoteSession; asking: boolean }) {
  const go = useGo();
  return (
    <button
      type="button"
      onClick={() => go({ page: "session", session: session.id })}
      className="flex min-h-10 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left active:bg-accent"
    >
      <StatusIcon status="awaiting_permission" asking={asking} className="size-3.5 text-permission" />
      <AgentLogo agent={session.agent} />
      <span className="min-w-0 grow truncate">{session.title}</span>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}

/** What needs the person, what works, and what was last worked on, of every computer */
function Overview({ computers, feeds, selected, attention, notifications }: HomeProps) {
  const t = useT();
  const [offered, setOffered] = useState(() => localStorage.getItem(OFFERED) === "1");
  const known = computers.filter((c) => feeds[c.id]?.sessions && feeds[c.id].phase !== "outdated");
  const said = known.some((c) => !feeds[c.id].stale);
  return (
    <>
      <Title text={t("sidebar.home")} busy={computers.some((c) => (feeds[c.id]?.phase ?? "connecting") === "connecting")} />
      <Scroll className="px-2 pb-24">
        {notifications.push === "off" && !offered && said && (
          <section className="mb-3 flex items-center rounded-xl border bg-card pl-3">
            <button
              type="button"
              disabled={notifications.busy}
              onClick={() => void notifications.toggle()}
              className="flex h-12 min-w-0 grow items-center gap-2.5 text-left disabled:opacity-50"
            >
              <Bell className="size-[18px] shrink-0" aria-hidden />
              <span className="truncate">{t("remote.notifyTurnOn")}</span>
            </button>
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
        {!known.length && <NotYet computer={computers[0].id} feed={feeds[computers[0].id]} />}
        {said && attention === 0 && <p className="px-2 pt-1 pb-2 text-muted-foreground">{t("remote.nothingWaiting")}</p>}
        {known.map((c) => (
          <Part key={c.id} computer={c.id} feed={feeds[c.id]}>
            <OverviewPart feed={feeds[c.id]} sessions={feeds[c.id].sessions!} selected={selected} name={computers.length > 1 ? computerName(c) : null} />
          </Part>
        ))}
      </Scroll>
    </>
  );
}

const RECENT = 5;

/** `name`: only when there are several computers */
function OverviewPart({ feed, sessions, selected, name }: { feed: FeedSummary; sessions: RemoteSession[]; selected: string | null; name: string | null }) {
  const t = useT();
  const { waiting, asking, access } = feed;
  const byId = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const answering = { operate: operates(access) };
  const asks = [
    ...waiting.map((w) => ({ id: w.id, from: w.session_id, question: w.kind === "question", w })),
    ...asking.map((flow) => ({ id: flow.id, from: flow.session_id, question: !!flow.question, flow })),
  ].flatMap((a) => {
    const session = byId.get(a.from);
    return session ? [{ ...a, session }] : [];
  });
  const stuck = sessions.filter((s) => s.status === "error" || s.status === "stalled");
  const working = sessions.filter((s) => s.status === "working" || s.status === "starting");
  const above = new Set([...asks.map((a) => a.session), ...stuck, ...working]);
  const recent = listed(sessions)
    .filter((s) => !above.has(s))
    .sort((a, b) => b.updated_at - a.updated_at)
    .slice(0, RECENT);
  const row = (s: RemoteSession) => <Item key={s.id} session={s} asking={isAsking(s, waiting)} selected={s.id === selected} repo />;
  const parts: [MessageKey, RemoteSession[]][] = [
    ["remote.stuck", stuck],
    ["status.working", working],
    ["remote.recent", recent],
  ];
  return (
    <>
      {name && (
        <h2 className="mt-3 flex h-9 min-w-0 items-center gap-2 px-2 font-medium">
          <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate">{name}</span>
        </h2>
      )}
      {asks.length > 0 && (
        <section>
          <Heading>{t("remote.needsYou")}</Heading>
          <ul className="flex flex-col gap-3">
            {asks.map((a) => (
              <li key={a.id} className="remote-asks flex flex-col gap-1">
                <From session={a.session} asking={a.question} />
                {"w" in a ? <Ask agent={a.session.agent} asked={a.w} {...answering} /> : <WorkflowAsk workflow={a.flow} {...answering} />}
              </li>
            ))}
          </ul>
        </section>
      )}
      {parts.map(
        ([label, inside]) =>
          inside.length > 0 && (
            <section key={label}>
              <Heading>{t(label)}</Heading>
              {inside.map(row)}
            </section>
          ),
      )}
    </>
  );
}

function AllSessions({ computers, feeds, shown, selected, feed }: HomeProps & { feed: FeedSummary | undefined }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const several = computers.length > 1;
  const current = computers.find((c) => c.id === shown)!;
  const busy = (feed?.phase ?? "connecting") === "connecting";
  return (
    <>
      <Title text={several ? computerName(current) : t("remote.sessions")} busy={busy} on={several ? () => setOpen(true) : undefined}>
        {operates(feed?.access) && feed?.version != null && (
          <IconButton Icon={Gauge} label={t("quota.title")} onClick={() => go({ page: "usage", computer: shown })} iconClassName="size-5" />
        )}
      </Title>
      <Scroll className="px-2 pb-24">
        {feed?.sessions && feed.phase !== "outdated" ? (
          <Part computer={shown} feed={feed}>
            <SessionList feed={feed} sessions={feed.sessions} selected={selected} />
          </Part>
        ) : (
          <NotYet computer={shown} feed={feed} />
        )}
      </Scroll>
      <Sheet title={t("remote.switchComputer")} open={open} onClose={() => setOpen(false)}>
        {computers.map((c) => (
          <SheetRow
            key={c.id}
            icon={<Monitor className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />}
            label={computerName(c)}
            detail={t(stateOf(feeds[c.id]))}
            on={c.id === shown}
            onClick={() => {
              show(c.id);
              setOpen(false);
            }}
          />
        ))}
      </Sheet>
    </>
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

function SessionList({ feed, sessions, selected }: { feed: FeedSummary; sessions: RemoteSession[]; selected: string | null }) {
  const t = useT();
  const go = useGo();
  const manages = useManages();
  const { waiting, asking, arrangement } = feed;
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
    <Item
      key={s.id}
      session={allowing.has(s.id) ? { ...s, status: "awaiting_permission" } : s}
      asking={isAsking(s, waiting)}
      selected={s.id === selected}
      repo={repo}
    />
  );
  return (
    <>
      <div className="px-1 pb-1">
        <SearchField value={query} onChange={setQuery} label={t("remote.search")} />
      </div>
      {found.length === 0 && <p className="px-2 py-3 text-muted-foreground">{t(sessions.length ? "remote.noResults" : "remote.noSessions")}</p>}
      {pinned.length > 0 && (
        <section>
          <Heading>
            <Pin className="mr-1.5 size-3.5" aria-hidden />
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
      {manages && !query.trim() && (
        <button
          type="button"
          onClick={() => go({ page: "trash" })}
          className="mt-3 flex h-12 w-full items-center gap-2.5 rounded-lg px-2 text-left text-muted-foreground active:bg-accent"
        >
          <Trash2 className="size-4 shrink-0" aria-hidden />
          <span className="grow">{t("sidebar.trash")}</span>
          <ChevronRight className="size-4 shrink-0" aria-hidden />
        </button>
      )}
    </>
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
          className="flex h-10 w-full min-w-0 items-center gap-1.5 rounded-lg px-2 text-left text-xs text-muted-foreground active:bg-accent"
        >
          <ChevronRight className={cn("size-3.5 shrink-0", open && "rotate-90")} aria-hidden />
          <span className="min-w-0 truncate">{name}</span>
          <span className="ml-auto font-mono tabular">{count}</span>
        </button>
      </h2>
      {open && sessions.slice(0, shown).map(row)}
      {open && sessions.length > shown && (
        <button type="button" onClick={() => setShown((n) => n + PAGE)} className="h-11 w-full rounded-lg text-xs text-muted-foreground active:bg-accent">
          {t("remote.more")}
        </button>
      )}
    </section>
  );
}
