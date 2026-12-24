import { WifiOff, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { useT } from "@/i18n";
import { ChangesScreen } from "./ChangesScreen";
import { Conversation } from "./Conversation";
import { useFeed } from "./feed";
import { HomeScreen } from "./HomeScreen";
import { go, replace, useRoute, useWide } from "./nav";
import { NewSession } from "./NewSession";
import { Pair } from "./Pair";
import { useBadge, useOnScreen, usePush } from "./push";
import type { Failure } from "./send";
import { Empty, IconButton, TopBar } from "./ui";
import { Sessions } from "./Workflows";

const NOTE_MS = 8000;

export function RemoteApp() {
  const t = useT();
  const route = useRoute();
  const wide = useWide();
  const open = route.page === "session" || route.page === "changes" ? route.session : null;
  const { phase, access, sessions, waiting, asking, arrangement, log, info, workflows, reconnect } = useFeed(open);
  // The list may not have it yet when its page opens
  const [started, setStarted] = useState<string | null>(null);
  // Kept here, not in the card it is about: a card already answered elsewhere is gone by the time this is read
  const [failure, setFailure] = useState<Failure | null>(null);
  const current = sessions?.find((s) => s.id === open) ?? null;
  // Sessions that cannot go on without the person
  const attention = useMemo(() => {
    const asked = new Set([...waiting.map((w) => w.session_id), ...asking.map((w) => w.session_id)]);
    return (sessions ?? []).filter((s) => asked.has(s.id) || s.status === "error" || s.status === "stalled").length;
  }, [sessions, waiting, asking]);
  const byId = useMemo(() => new Map((sessions ?? []).map((s) => [s.id, s])), [sessions]);
  const notifications = usePush(phase === "live");
  useOnScreen(phase === "live");
  useBadge(sessions && attention);
  useEffect(() => {
    // A tapped notification, when the page was already open
    const told = (e: MessageEvent<{ open?: string }>) => {
      if (e.data.open) go({ page: "session", session: e.data.open });
    };
    navigator.serviceWorker?.addEventListener("message", told);
    return () => navigator.serviceWorker?.removeEventListener("message", told);
  }, []);
  useEffect(() => {
    if (!failure) return;
    const timer = setTimeout(() => setFailure(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [failure]);

  if (phase === "unpaired") return <Pair onPaired={reconnect} />;
  if (phase === "unapproved") return <Unapproved />;

  const operate = access === "operate";
  const detail =
    route.page === "home" ? null : route.page === "new" ? (
      operate ? (
        <NewSession
          onStarted={(id, failure) => {
            setStarted(id);
            setFailure(failure);
            // Back from the new session goes to the list, not to this form
            replace({ page: "session", session: id });
          }}
        />
      ) : (
        <>
          <TopBar title={t("remote.newSession")} parent={{ page: "home" }} />
          <Empty text={t(sessions ? "remote.viewing" : "remote.connecting")} />
        </>
      )
    ) : route.page === "changes" ? (
      <ChangesScreen key={open} session={current} sessionId={route.session} />
    ) : current ? (
      <Conversation
        key={open}
        session={current}
        log={log}
        info={info}
        waiting={waiting.filter((w) => w.session_id === open)}
        asking={asking.filter((w) => w.session_id === open)}
        workflows={workflows}
        operate={operate}
        onFailure={setFailure}
      />
    ) : (
      <>
        <TopBar title="" parent={{ page: "home" }} />
        <Empty text={t(sessions && open !== started ? "remote.gone" : "remote.connecting")} />
      </>
    );

  return (
    <Sessions value={byId}>
      <div className="remote-screen flex flex-col bg-sidebar pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] text-sm text-foreground">
        {phase === "offline" && (
          <p role="status" className="flex shrink-0 items-center justify-center gap-2 bg-muted px-4 py-2 text-xs">
            <WifiOff className="size-4" aria-hidden />
            {t("remote.offline")}
          </p>
        )}
        <div className="relative flex min-h-0 grow">
          {/* Stays under what is open, so it is where it was on the way back */}
          <div
            className={wide ? "flex w-80 shrink-0 flex-col border-r bg-sidebar" : "absolute inset-0 flex flex-col bg-sidebar"}
            inert={!wide && detail !== null}
          >
            <HomeScreen
              sessions={sessions}
              waiting={waiting}
              asking={asking}
              arrangement={arrangement}
              access={access}
              selected={wide ? open : null}
              attention={attention}
              notifications={notifications}
              onFailure={setFailure}
            />
          </div>
          {detail ? (
            <div className={wide ? "flex min-w-0 grow flex-col bg-background" : "absolute inset-0 flex flex-col bg-background"}>{detail}</div>
          ) : (
            wide && (
              <div className="grow bg-background">
                <Empty text={t("remote.chooseSession")} />
              </div>
            )
          )}
          {failure && (
            <div role="alert" className="absolute inset-x-3 top-14 z-40 mx-auto flex max-w-md items-start rounded-lg border bg-popover pl-3 text-xs shadow-md">
              <p className="min-w-0 grow py-3 leading-relaxed break-words">{t(`remote.${failure.reason}`, { error: failure.message })}</p>
              <IconButton Icon={X} label={t("remote.close")} onClick={() => setFailure(null)} />
            </div>
          )}
        </div>
      </div>
    </Sessions>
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
