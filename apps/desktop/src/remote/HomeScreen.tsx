import { Bell, ChevronRight, ChevronsUpDown, Inbox, MessagesSquare, Monitor, Pin, Plus as PlusIcon, Search, Settings, X, type LucideIcon } from "lucide-react";
import { useMemo, useState } from "react";

import { AgentLogo } from "@/components/agentLogo";
import { StatusIcon } from "@/components/status";
import { Button } from "@/components/ui/button";
import { useT, type MessageKey } from "@/i18n";
import { cn } from "@/lib/utils";
import { CHAT_GROUP, groupsOf, pinnedOf } from "@/state/sidebarOrder";
import { Ask } from "./Asks";
import { computerName, OnComputer, show, useGo, type Computer } from "./computers";
import { attentionOf, type Feed, type Phase, type RemoteSession } from "./feed";
import { go } from "./nav";
import type { usePush } from "./push";
import type { Failure } from "./send";
import { SettingsScreen, stateOf } from "./SettingsScreen";
import { isAsking, SessionRow } from "./status";
import { Heading, IconButton, Scroll, Sheet, SheetRow, TopBar } from "./ui";
import { WorkflowAsk } from "./Workflows";

type Tab = "waiting" | "sessions" | "settings";

const TABS: { id: Tab; Icon: LucideIcon; label: MessageKey }[] = [
  { id: "waiting", Icon: Inbox, label: "remote.needsYou" },
  { id: "sessions", Icon: MessagesSquare, label: "remote.sessions" },
  { id: "settings", Icon: Settings, label: "remote.settings" },
];

export interface HomeProps {
  computers: Computer[];
  /** What each computer sent, by its id */
  feeds: Record<string, Feed>;
  /** The computer whose sessions are listed */
  shown: string;
  /** The session open beside the list */
  selected: string | null;
  attention: number;
  notifications: ReturnType<typeof usePush>;
  onFailure: (failure: Failure | null) => void;
}

/** A connected computer's part of a list */
interface PartProps extends Pick<HomeProps, "selected" | "onFailure"> {
  feed: Feed;
  sessions: RemoteSession[];
}

export function HomeScreen(props: HomeProps) {
  const t = useT();
  const [tab, setTab] = useState<Tab>("waiting");
  const { computers, feeds, shown, attention } = props;
  const feed = feeds[shown];
  return (
    <>
      <TopBar title={t(TABS.find((x) => x.id === tab)!.label)}>
        {tab !== "settings" && feed?.access === "operate" && (
          <IconButton Icon={PlusIcon} label={t("remote.newSession")} onClick={() => go({ page: "new", computer: shown })} />
        )}
      </TopBar>
      {tab === "settings" ? (
        <SettingsScreen computers={computers} feeds={feeds} notifications={props.notifications} />
      ) : tab === "waiting" ? (
        <WaitingList {...props} />
      ) : (
        <Scroll className="px-2 pb-4">
          {computers.length > 1 && <Switcher computers={computers} feeds={feeds} shown={shown} />}
          {feed?.sessions ? (
            <OnComputer value={shown}>
              <SessionList key={shown} {...props} feed={feed} sessions={feed.sessions} />
            </OnComputer>
          ) : (
            <NotYet phase={feed?.phase} />
          )}
        </Scroll>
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

/** Why a computer's sessions are not here */
function NotYet({ phase = "connecting" }: { phase?: Phase }) {
  const t = useT();
  return (
    <p className="px-2 py-3 text-xs leading-relaxed text-muted-foreground">
      {t(
        phase === "unapproved"
          ? "remote.unapprovedHint"
          : phase === "unpaired"
            ? "remote.pairAgain"
            : phase === "offline" || phase === "outdated"
              ? `remote.${phase}`
              : "remote.connecting",
      )}
    </p>
  );
}

/** Which computer's sessions are listed */
function Switcher({ computers, feeds, shown }: Pick<HomeProps, "computers" | "feeds" | "shown">) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const current = computers.find((c) => c.id === shown)!;
  return (
    <>
      <button
        type="button"
        aria-label={`${t("remote.switchComputer")}: ${computerName(current)}`}
        onClick={() => setOpen(true)}
        className="mb-1 flex h-10 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 text-left active:bg-accent"
      >
        <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 truncate font-medium">{computerName(current)}</span>
        <ChevronsUpDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      </button>
      <Sheet title={t("remote.switchComputer")} open={open} onClose={() => setOpen(false)}>
        {computers.map((c) => (
          <SheetRow
            key={c.id}
            icon={<Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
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

const OFFERED = "plyfold.remote.pushOffered";

/** Whose question it is, above the question. Opens the session */
function From({ session, asking }: { session: RemoteSession; asking: boolean }) {
  const go = useGo();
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

function WaitingList({ computers, feeds, selected, notifications, onFailure }: HomeProps) {
  const t = useT();
  const [offered, setOffered] = useState(() => localStorage.getItem(OFFERED) === "1");
  const known = computers.filter((c) => feeds[c.id]?.sessions);
  const quiet = known.every((c) => attentionOf(feeds[c.id]) === 0);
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
      {!known.length ? (
        <NotYet phase={feeds[computers[0].id]?.phase} />
      ) : (
        quiet && <p className="px-2 py-3 text-xs text-muted-foreground">{t("remote.nothingWaiting")}</p>
      )}
      {known.map((c) => (
        <OnComputer key={c.id} value={c.id}>
          <WaitingPart
            feed={feeds[c.id]}
            sessions={feeds[c.id].sessions!}
            selected={selected}
            onFailure={onFailure}
            name={computers.length > 1 ? computerName(c) : null}
          />
        </OnComputer>
      ))}
    </Scroll>
  );
}

/** What waits and what works on one computer. `name`: only when there are several */
function WaitingPart({ feed, sessions, selected, onFailure, name }: PartProps & { name: string | null }) {
  const t = useT();
  const { waiting, asking, access } = feed;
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
  if (!asks.length && !stuck.length && !working.length) return null;
  return (
    <>
      {name && (
        <h2 className="mt-2 flex h-8 min-w-0 items-center gap-2 px-2 font-medium">
          <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate">{name}</span>
        </h2>
      )}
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

function SessionList({ feed, sessions, selected }: PartProps) {
  const t = useT();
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
    <SessionRow
      key={s.id}
      session={allowing.has(s.id) ? { ...s, status: "awaiting_permission" } : s}
      asking={isAsking(s, waiting)}
      selected={s.id === selected}
      repo={repo}
    />
  );
  return (
    <>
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
