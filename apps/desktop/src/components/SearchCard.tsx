import { Equal, GitCompare, KeyRound, ListChecks, MessageSquare, PanelBottom, PanelRight, Plus, Search, Settings, Square } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { PLAIN_TEXT } from "@/lib/fields";
import { useT } from "@/i18n";
import { repoName } from "@/lib/format";
import { cn } from "@/lib/utils";
import { MIN_QUERY, searchSessions, type SessionHit } from "@/state/find";
import { restoreTranscript, useStore, isListedRecord, type SessionView } from "@/state/store";
import type { TranscriptItem } from "@/state/transcript";
import { ProviderLogo } from "./icons";
import { Keys } from "./Keys";
import { isImeKey } from "@/lib/keys";
import { keysOf } from "@/lib/keymap";
import { useBindings } from "@/state/keys";

interface Entry {
  key: string;
  label: string;
  keys?: string[];
  hint?: string;
  icon: React.ReactNode;
  run: () => void;
}

/** Saved logs, keyed by session and its updated time, so typing again does not re-read them */
const historyCache = new Map<string, Promise<TranscriptItem[]>>();
/** Long sessions hold tens of megabytes once read, so only the latest few stay while the card is open */
const MAX_CACHED_HISTORIES = 24;

function loadHistory(v: SessionView): Promise<TranscriptItem[]> {
  const key = `${v.record.id}:${v.record.updated_at}`;
  const cached = historyCache.get(key);
  if (cached) return cached;
  if (historyCache.size >= MAX_CACHED_HISTORIES) {
    const first = historyCache.keys().next().value;
    if (first) historyCache.delete(first);
  }
  // The saved transcript when there is one; otherwise built from the log, and saved for the next search
  const pending = restoreTranscript(v.record.id)
    .then((restored) => restored.transcript.items)
    .catch((error) => {
      if (historyCache.get(key) === pending) historyCache.delete(key);
      throw error;
    });
  historyCache.set(key, pending);
  return pending;
}

/** The ⌘K search card. */
export function SearchCard() {
  const open = useStore((s) => s.searchOpen);
  if (!open) return null;
  return <SearchCardContent />;
}

function SearchCardContent() {
  const t = useT();
  // Closing the card lets go of every log it read
  useEffect(() => () => historyCache.clear(), []);
  const bindings = useBindings();
  const records = useStore((s) => s.records);
  const { setSearchOpen, openInPane, newDraft, cancel, openSettings, openProfiles } = useStore.getState();
  const focusedId = useStore((s) => s.panes[s.focusedPane]);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const [messageHits, setMessageHits] = useState<SessionHit[]>([]);
  const [searching, setSearching] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);

  const listed = useMemo(
    () =>
      Object.values(records)
        .filter(isListedRecord)
        .sort((a, b) => b.updated_at - a.updated_at),
    [records],
  );
  // Message hits start at two characters. A newer keystroke drops the previous search
  useEffect(() => {
    const needle = q.trim();
    if (needle.length < MIN_QUERY) {
      setMessageHits([]);
      setSearching(false);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      setSearching(true);
      const allSessions = useStore.getState().sessions;
      void searchSessions(
        listed.map((r) => {
          const v = allSessions[r.id];
          return { id: r.id, title: r.title, items: v?.historyLoaded ? v.transcript.items : null };
        }),
        needle,
        (id) => {
          const v = useStore.getState().sessions[id];
          return v ? loadHistory(v) : Promise.resolve([]);
        },
        () => current,
      ).then((hits) => {
        if (!current) return;
        setMessageHits(hits);
        setSearching(false);
      });
    }, 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [q, listed]);

  const close = () => setSearchOpen(false);
  const entries = useMemo<{ title: string; items: Entry[] }[]>(() => {
    const needle = q.trim().toLowerCase();
    const match = (s: string) => !needle || s.toLowerCase().includes(needle);
    const recent = listed
      .filter((r) => match(r.title) || match(r.profile))
      .slice(0, needle ? 8 : 4)
      .map<Entry>((r) => ({
        key: r.id,
        label: r.title,
        hint: repoName(r.repo_path),
        icon: <ProviderLogo agent={r.agent} className="text-muted-foreground" />,
        run: () => void openInPane(r.id),
      }));
    const messages: Entry[] =
      needle.length < MIN_QUERY
        ? []
        : messageHits.map((h) => ({
            key: `msg:${h.sessionId}:${h.itemIndex}`,
            label: h.excerpt,
            hint: h.title,
            icon: <MessageSquare className="size-3.5" />,
            run: () => {
              const query = q.trim();
              void openInPane(h.sessionId)
                .catch(() => {})
                .then(() => useStore.getState().showFind(h.sessionId, query, h.matchIndex));
            },
          }));
    const commands: Entry[] = [
      { key: "new", label: t("search.newSession"), keys: keysOf(bindings.newSession), icon: <Plus className="size-3.5" />, run: () => newDraft() },
      { key: "mode", label: t("search.switchMode"), keys: ["shift", "tab"], icon: <ListChecks className="size-3.5" />, run: () => {} },
      {
        key: "stop",
        label: t("search.stopTurn"),
        keys: keysOf(bindings.stop),
        icon: <Square className="size-3.5" />,
        run: () => focusedId && void cancel(focusedId),
      },
      // The focused session's changes (worktree sessions only)
      ...(focusedId && records[focusedId]?.worktree_path
        ? [
            {
              key: "diff",
              label: t("pane.viewChanges"),
              keys: keysOf(bindings.openDiff),
              icon: <GitCompare className="size-3.5" />,
              run: () => useStore.getState().openDiff(focusedId),
            },
          ]
        : []),
      {
        key: "splitRight",
        label: t("pane.splitRight"),
        keys: keysOf(bindings.splitRight),
        icon: <PanelRight className="size-3.5" />,
        run: () => useStore.getState().splitFocused("right"),
      },
      {
        key: "splitDown",
        label: t("pane.splitDown"),
        keys: keysOf(bindings.splitDown),
        icon: <PanelBottom className="size-3.5" />,
        run: () => useStore.getState().splitFocused("bottom"),
      },
      {
        key: "even",
        label: t("pane.evenLayout"),
        keys: keysOf(bindings.evenLayout),
        icon: <Equal className="size-3.5" />,
        run: () => useStore.getState().evenLayout(),
      },
      { key: "settings", label: t("search.settings"), keys: keysOf(bindings.settings), icon: <Settings className="size-3.5" />, run: () => openSettings() },
      { key: "profiles", label: t("search.profiles"), icon: <KeyRound className="size-3.5" />, run: () => openProfiles() },
    ].filter((c) => match(c.label));
    return [
      { title: t("search.recent"), items: recent },
      { title: t("search.messages"), items: messages },
      { title: t("search.commands"), items: commands },
    ].filter((g) => g.items.length > 0);
  }, [q, listed, messageHits, focusedId, records, openInPane, newDraft, cancel, openSettings, openProfiles, t, bindings]);

  const flat = entries.flatMap((g) => g.items);
  const choose = (e: Entry | undefined) => {
    if (!e) return;
    close();
    e.run();
  };

  return (
    <>
      <button key="backdrop" type="button" aria-label={t("search.close")} onClick={close} className="fixed inset-0 z-50 cursor-default bg-black/45" />

      <div
        role="dialog"
        aria-label={t("search.label")}
        className={cn(
          "fixed top-24 left-1/2 z-[70] -ml-[280px] flex w-[560px] flex-col nested-radius [--nested-padding:calc(var(--spacing)*2)] border bg-card/85 shadow-[0_16px_48px_rgba(0,0,0,.55),inset_0_1px_0_rgba(255,255,255,.06)] backdrop-blur-2xl backdrop-saturate-150 transition-opacity duration-150",
        )}
        onKeyDown={(e) => {
          if (e.key === "Escape") close();
          else if (e.key === "ArrowDown") {
            e.preventDefault();
            setSel((s) => Math.min(s + 1, flat.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setSel((s) => Math.max(s - 1, 0));
          } else if (e.key === "Enter" && !isImeKey(e)) choose(flat[sel]);
        }}
      >
        <div className="flex h-11 items-center gap-2.5 border-b px-3.5">
          <Search className="size-4 text-muted-foreground" aria-hidden />
          <input
            ref={input}
            {...PLAIN_TEXT}
            aria-label={t("search.placeholder")}
            placeholder={t("search.placeholder")}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setSel(0);
            }}
            className="grow bg-transparent text-base outline-none placeholder:text-muted-foreground"
          />
          <Keys keys={["esc"]} />
        </div>
        <div className="flex max-h-[420px] flex-col gap-0.5 overflow-y-auto p-(--nested-padding)">
          {searching && messageHits.length === 0 && q.trim().length >= MIN_QUERY && (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">{t("search.searching")}</p>
          )}
          {flat.length === 0 && !searching && <p className="px-2 py-3 text-xs text-muted-foreground">{t("search.noResults")}</p>}
          {entries.map((g) => (
            <div key={g.title} className="flex flex-col gap-0.5">
              <div className="px-2 pt-2 pb-1 text-xs text-muted-foreground">{g.title}</div>
              {g.items.map((e) => {
                const i = flat.indexOf(e);
                return (
                  <button
                    key={e.key}
                    type="button"
                    onMouseEnter={() => setSel(i)}
                    onClick={() => choose(e)}
                    className={cn("flex h-8 w-full items-center gap-2.5 rounded-md px-2", i === sel && "bg-muted")}
                  >
                    <span className="flex text-muted-foreground">{e.icon}</span>
                    <span className="grow truncate text-left">{e.label}</span>
                    {e.keys ? <Keys keys={e.keys} /> : <span className="max-w-[40%] truncate text-xs text-muted-foreground">{e.hint}</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <div className="flex h-8 items-center gap-4 border-t px-3.5 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <Keys keys={["up", "down"]} />
            {t("search.navigate")}
          </span>
          <span className="flex items-center gap-1.5">
            <Keys keys={["enter"]} />
            {t("search.open")}
          </span>
        </div>
      </div>
    </>
  );
}
