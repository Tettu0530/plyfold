import { WifiOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useT } from "@/i18n";
import { AddComputer } from "./AddComputer";
import { ChangesScreen } from "./ChangesScreen";
import { ComputerPage } from "./ComputerPage";
import { computerName, nameComputer, useComputers, useShown, type Computer } from "./computers";
import { Conversation } from "./Conversation";
import { attentionOf, operates, useFeed, type Feed, type FeedSummary } from "./feed";
import { HomeScreen } from "./HomeScreen";
import { About } from "./manage";
import { go, replace, useRoute, useWide, type Route } from "./nav";
import { NewSession } from "./NewSession";
import { Notes, tell } from "./notes";
import { AwaitingApproval, Pair } from "./Pair";
import { toKey, useBadge, useOnScreen, usePush } from "./push";
import { LanguagePage, ThemePage } from "./SettingsScreen";
import { TrashPage } from "./TrashPage";
import { Empty, Loading, TopBar } from "./ui";
import { UsagePage } from "./UsagePage";
import { Sessions } from "./Workflows";

const NO_SUMMARY: FeedSummary = {
  phase: "connecting",
  name: null,
  access: "view",
  version: null,
  sessions: null,
  stale: true,
  waiting: [],
  asking: [],
  arrangement: { sort: "recent", chat_name: "", order: [] },
  reconnect: () => {},
};

const NO_FEED: Feed = {
  ...NO_SUMMARY,
  summary: NO_SUMMARY,
  log: undefined,
  info: null,
  workflows: [],
};

/** The connection to one computer, kept while it is on the list */
function Connection({ computer, session, onFeed }: { computer: string; session: string | null; onFeed: (computer: string, feed: Feed) => void }) {
  const feed = useFeed(computer, session);
  useOnScreen(computer, feed.phase === "live");
  useEffect(() => onFeed(computer, feed), [computer, feed, onFeed]);
  useEffect(() => {
    if (feed.name) nameComputer(computer, feed.name);
  }, [computer, feed.name]);
  return null;
}

export function RemoteApp() {
  const route = useRoute();
  const computers = useComputers();
  const [feeds, setFeeds] = useState<Record<string, Feed>>({});
  const [summaries, setSummaries] = useState<Record<string, FeedSummary>>({});
  const onFeed = useCallback((computer: string, feed: Feed) => {
    setFeeds((all) => (all[computer] === feed ? all : { ...all, [computer]: feed }));
    setSummaries((all) => (all[computer] === feed.summary ? all : { ...all, [computer]: feed.summary }));
  }, []);
  const open = route.page === "session" || route.page === "changes" ? route : null;
  return (
    <>
      {computers.map((c) => (
        <Connection key={c.id} computer={c.id} session={open?.computer === c.id ? open.session : null} onFeed={onFeed} />
      ))}
      <Screens route={route} computers={computers} feeds={feeds} summaries={summaries} />
    </>
  );
}

function Screens({
  route,
  computers,
  feeds,
  summaries,
}: {
  route: Route;
  computers: Computer[];
  feeds: Record<string, Feed>;
  summaries: Record<string, FeedSummary>;
}) {
  const t = useT();
  const wide = useWide();
  const shown = useShown();
  const open = route.page === "session" || route.page === "changes" ? route.session : null;
  // The list may not have it yet when its page opens
  const [started, setStarted] = useState<string | null>(null);
  const counts = useMemo(
    () =>
      Object.fromEntries(computers.flatMap((c) => (summaries[c.id]?.stale === false ? [[c.id, attentionOf(summaries[c.id])]] : []))) as Record<string, number>,
    [computers, summaries],
  );
  const liveKeys = useMemo(() => computers.filter((c) => summaries[c.id]?.phase === "live").map((c) => toKey(c.id)), [computers, summaries]);
  const notifications = usePush(liveKeys);
  const totalAttention = useMemo(() => Object.values(counts).reduce((sum, n) => sum + n, 0), [counts]);
  useBadge(counts);
  useEffect(() => {
    // A tapped notification, when the page was already open
    const told = (e: MessageEvent<{ open?: string; computer?: string }>) => {
      if (e.data.open) go({ page: "session", computer: e.data.computer ?? "", session: e.data.open });
    };
    navigator.serviceWorker?.addEventListener("message", told);
    return () => navigator.serviceWorker?.removeEventListener("message", told);
  }, []);

  /** The computer what is open is on, or whose sessions are listed */
  const computer = "computer" in route ? route.computer : shown;
  const feed = feeds[computer] ?? NO_FEED;
  const { phase, access, sessions, stale, waiting, asking, log, info, workflows } = feed;
  const byId = useMemo(() => new Map((sessions ?? []).map((s) => [s.id, s])), [sessions]);
  const current = byId.get(open ?? "") ?? null;

  // With one computer there is nothing else to show. With more, the settings say it
  if (computers.length === 1 && phase === "unpaired") return <Pair onPaired={feeds[""].reconnect} />;
  if (computers.length === 1 && phase === "unapproved") return <AwaitingApproval />;

  const operate = operates(access);
  const page = (): React.ReactNode => {
    switch (route.page) {
      case "home":
        return null;
      case "add":
      case "pair":
        return (
          <AddComputer
            key={route.page}
            again={route.page === "pair" ? route.computer : null}
            from={computers.find((c) => feeds[c.id]?.phase === "live")?.id ?? null}
            onPaired={(id) => feeds[id]?.reconnect()}
          />
        );
      case "theme":
        return <ThemePage />;
      case "language":
        return <LanguagePage />;
      case "computer":
        return <ComputerPage key={computer} computer={computers.find((c) => c.id === computer)} feed={feed} />;
      case "usage":
        return <UsagePage key={computer} />;
      case "trash":
        return <TrashPage key={computer} />;
      case "new":
        if (operate)
          return (
            <NewSession
              key={computer}
              version={feed.version}
              onStarted={(id, failure) => {
                setStarted(id);
                tell(failure);
                // Back from the new session goes to the list, not to this form
                replace({ page: "session", computer, session: id }, "push");
              }}
            />
          );
        return (
          <>
            <TopBar title={t("remote.newSession")} parent={{ page: "home" }} />
            {sessions ? <Empty text={t("remote.viewing")} /> : <Loading />}
          </>
        );
      case "changes":
        return <ChangesScreen key={open} session={current} sessionId={route.session} access={access} />;
      case "session":
        if (current)
          return (
            <Conversation
              key={open}
              session={current}
              log={log}
              info={info}
              waiting={waiting.filter((w) => w.session_id === open)}
              asking={asking.filter((w) => w.session_id === open)}
              workflows={workflows}
              operate={operate}
            />
          );
        return (
          <>
            <TopBar title="" parent={{ page: "home" }} />
            {stale || open === started ? <Loading /> : <Empty text={t("remote.gone")} />}
          </>
        );
    }
  };
  const detail = page();

  return (
    <div className="remote-screen flex flex-col bg-sidebar pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] text-sm text-foreground">
      {phase === "offline" && (
        <div role="status" className="flex min-h-11 shrink-0 items-center gap-2 border-b bg-muted pl-4 text-xs">
          <WifiOff className="size-4 shrink-0" aria-hidden />
          <span className="min-w-0 grow truncate">{t("remote.offlineNamed", { name: nameOf(computers, computer) })}</span>
          <button type="button" onClick={feed.reconnect} className="h-11 shrink-0 px-4 font-medium active:bg-accent">
            {t("remote.retry")}
          </button>
        </div>
      )}
      <div className="relative flex min-h-0 grow">
        {/* Stays under what is open, so it is where it was on the way back */}
        <div
          className={wide ? "relative flex w-88 shrink-0 flex-col border-r bg-sidebar" : "absolute inset-0 flex flex-col bg-sidebar"}
          inert={!wide && detail !== null}
        >
          <HomeScreen
            computers={computers}
            feeds={summaries}
            shown={shown}
            selected={wide ? open : null}
            attention={totalAttention}
            notifications={notifications}
          />
        </div>
        {detail ? (
          <div className={wide ? "relative flex min-w-0 grow flex-col bg-background" : "absolute inset-0 flex flex-col bg-background"}>
            <About computer={computer} feed={feed}>
              <Sessions value={byId}>{detail}</Sessions>
            </About>
          </div>
        ) : (
          wide && (
            <div className="grow bg-background">
              <Empty text={t("remote.chooseSession")} />
            </div>
          )
        )}
        <Notes at={route.page === "session" || route.page === "new" ? "top" : detail && route.page !== "changes" ? "bottom" : "bar"} />
      </div>
    </div>
  );
}

const nameOf = (computers: Computer[], id: string) => {
  const computer = computers.find((c) => c.id === id);
  return computer ? computerName(computer) : "";
};
