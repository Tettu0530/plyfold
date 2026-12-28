// The GitHub button of a new session: choose a repository, then an issue, a pull request or a branch of it to start from.
// A pasted link goes straight to what it points at
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { ChevronLeft, CircleAlert, CircleDot, FolderOpen, FolderGit2, GitBranch, GitPullRequest, Lock, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import type { GithubEntry, GithubLink, GithubListKind, GithubRepo } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  acceptSetup,
  cancelGithubClone,
  clearGithubLink,
  dismissSetup,
  isGithubLink,
  openGithub,
  pickGithub,
  readGithubLink,
  startFromGithub,
  useGithubStart,
} from "@/state/githubStart";
import { useStore } from "@/state/store";
import { GithubLogo, Spinner } from "../icons";

/** Wait this long after the last key before asking GitHub again */
const QUERY_DELAY_MS = 300;
const PRIMARY = "h-7 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40";
const SECONDARY = "h-7 rounded-md border border-input px-3 text-xs hover:bg-accent";

function TargetRow({ target, title }: { target: GithubLink["target"]; title: string | undefined }) {
  if (target.kind === "repo") return null;
  const Icon = target.kind === "branch" ? GitBranch : target.kind === "pull" ? GitPullRequest : CircleDot;
  return (
    <p className="m-0 flex min-w-0 items-center gap-1.5">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="shrink-0 font-mono tabular">{target.kind === "branch" ? target.path : `#${target.number}`}</span>
      {title && <span className="min-w-0 truncate text-muted-foreground">{title}</span>}
    </p>
  );
}

interface Row {
  key: string;
  icon: typeof GitBranch;
  number?: number | null;
  label: string;
  mono?: boolean;
  locked?: boolean;
  choose: () => void;
}

/** A search line and what it finds: ↑↓ to select, ⏎ to choose */
function SearchList({
  query,
  onQuery,
  placeholder,
  rows,
  loading,
  error,
}: {
  query: string;
  onQuery: (text: string) => void;
  placeholder: string;
  rows: Row[];
  loading: boolean;
  error: string | null;
}) {
  const t = useT();
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const cur = Math.min(active, rows.length - 1);
  const show = (i: number) => {
    setActive(i);
    listRef.current?.children[i]?.scrollIntoView({ block: "nearest" });
  };
  return (
    <>
      <label className="flex h-8 items-center gap-2 rounded-md border border-input px-2 focus-within:border-ring">
        <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <input
          autoFocus
          {...PLAIN_TEXT}
          role="combobox"
          aria-expanded={rows.length > 0}
          aria-controls="github-list"
          aria-activedescendant={rows[cur] ? `github-row-${cur}` : undefined}
          aria-label={placeholder}
          placeholder={placeholder}
          value={query}
          onChange={(e) => {
            setActive(0);
            onQuery(e.target.value);
          }}
          onKeyDown={(e) => {
            if (isImeKey(e)) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (rows.length) show((cur + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              // While a search runs, the rows are still those of the text before
              if (!loading) rows[cur]?.choose();
            }
          }}
          className="min-w-0 grow bg-transparent text-xs outline-none placeholder:text-muted-foreground"
        />
        {loading && <Spinner className="size-3 shrink-0" />}
      </label>
      {error && <p className="m-0 px-1 py-1 whitespace-pre-wrap text-muted-foreground">{error}</p>}
      {!error && rows.length === 0 && <p className="m-0 px-1 py-1 text-muted-foreground">{t(loading ? "draft.sourceLoading" : "draft.sourceEmpty")}</p>}
      <div ref={listRef} id="github-list" role="listbox" aria-label={placeholder} className={cn("max-h-72 overflow-y-auto", rows.length === 0 && "hidden")}>
        {rows.map((r, i) => (
          <button
            key={r.key}
            type="button"
            role="option"
            id={`github-row-${i}`}
            aria-selected={i === cur}
            title={r.label}
            onMouseMove={() => setActive(i)}
            onClick={r.choose}
            className={cn("flex h-8 w-full items-center gap-2 rounded-md px-2 text-left", i === cur && "bg-accent")}
          >
            <r.icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            {r.number != null && <span className="shrink-0 font-mono tabular text-muted-foreground">#{r.number}</span>}
            <span className={cn("min-w-0 truncate", r.mono && "font-mono")}>{r.label}</span>
            {r.locked && <Lock className="ml-auto size-3 shrink-0 text-muted-foreground" aria-label={t("draft.githubPrivate")} />}
          </button>
        ))}
      </div>
    </>
  );
}

/** The person's repositories as they were last read: shown at once, while they are read again */
let knownRepos: GithubRepo[] = [];

function RepoList({ id, onPick }: { id: string; onPick: (repo: string) => void }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [repos, setRepos] = useState(knownRepos);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api
      .githubRepos()
      .then(
        (found) => {
          knownRepos = found;
          if (alive) setRepos(found);
        },
        (e: unknown) => alive && setError(String(e)),
      )
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, []);
  const typed = query.trim();
  const shown = repos.filter((r) => r.name.toLowerCase().includes(typed.toLowerCase()));
  // One that is not the person's own, by its full name
  const other = /^[\w-]+\/[\w.-]+$/.test(typed) && !shown.some((r) => r.name.toLowerCase() === typed.toLowerCase());
  const rows = [...(other ? [{ name: typed, private: false }] : []), ...shown].map((r) => ({
    key: r.name,
    icon: FolderGit2,
    label: r.name,
    mono: true,
    locked: r.private,
    choose: () => onPick(r.name),
  }));
  return (
    <SearchList
      query={query}
      onQuery={(text) => (isGithubLink(text) ? void pickGithub(id, text) : setQuery(text))}
      placeholder={t("draft.githubSearchRepos")}
      rows={rows}
      // A list that is known can be chosen from while it is read again
      loading={loading && repos.length === 0 && !other}
      error={rows.length === 0 ? error : null}
    />
  );
}

const KINDS = [
  { kind: "issues", icon: CircleDot, label: "draft.githubIssues" },
  { kind: "pulls", icon: GitPullRequest, label: "draft.githubPulls" },
  { kind: "branches", icon: GitBranch, label: "draft.githubBranches" },
] as const satisfies readonly { kind: GithubListKind; icon: typeof GitBranch; label: string }[];

function RepoContents({ id, repo, current, onBack }: { id: string; repo: string; current: boolean; onBack: () => void }) {
  const t = useT();
  const [kind, setKind] = useState<GithubListKind>("issues");
  const [query, setQuery] = useState("");
  // With what they were asked for, so that rows of another list are never shown
  const [found, setFound] = useState<{ kind: GithubListKind; query: string; rows: GithubEntry[]; error: string | null } | null>(null);
  const asked = query.trim();
  useEffect(() => {
    let alive = true;
    const timer = setTimeout(
      () => {
        api.githubList(repo, kind, asked).then(
          (rows) => alive && setFound({ kind, query: asked, rows, error: null }),
          (e: unknown) => alive && setFound({ kind, query: asked, rows: [], error: String(e) }),
        );
      },
      asked ? QUERY_DELAY_MS : 0,
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [repo, kind, asked]);
  const here = found?.kind === kind ? found : null;
  const { icon } = KINDS.find((k) => k.kind === kind)!;
  return (
    <>
      <Header label={repo} back={t("draft.githubOtherRepo")} onBack={onBack}>
        {!current && (
          <button type="button" onClick={() => void pickGithub(id, `https://github.com/${repo}`, true)} className={cn(SECONDARY, "ml-auto shrink-0")}>
            {t("draft.githubUse")}
          </button>
        )}
      </Header>
      <div role="radiogroup" aria-label={repo} className="flex flex-wrap gap-1">
        {KINDS.map((k) => (
          <button
            key={k.kind}
            type="button"
            role="radio"
            aria-checked={k.kind === kind}
            onClick={() => setKind(k.kind)}
            className={cn(
              "flex h-7 items-center gap-1.5 rounded-md px-2",
              k.kind === kind ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <k.icon className="size-3.5" aria-hidden />
            {t(k.label)}
          </button>
        ))}
      </div>
      <SearchList
        key={kind}
        query={query}
        onQuery={(text) => (isGithubLink(text) ? void pickGithub(id, text) : setQuery(text))}
        placeholder={t("draft.githubSearch")}
        rows={(here?.rows ?? []).map((e) => ({
          key: e.link,
          icon,
          number: e.number,
          label: e.title,
          mono: kind === "branches",
          choose: () => void pickGithub(id, e.link, true),
        }))}
        loading={here?.query !== asked}
        error={here?.error ? t("draft.sourceError", { error: here.error }) : null}
      />
    </>
  );
}

function Header({ label, back, onBack, children }: { label: string; back: string; onBack?: () => void; children?: React.ReactNode }) {
  return (
    <div className="flex min-h-7 min-w-0 items-center gap-1">
      {onBack && (
        <button
          type="button"
          aria-label={back}
          title={back}
          onClick={onBack}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ChevronLeft className="size-4" aria-hidden />
        </button>
      )}
      <span className="min-w-0 truncate px-1 font-mono">{label}</span>
      {children}
    </div>
  );
}

/** What the link points at, where its clone goes, and the button that starts it */
function LinkDetails({ id }: { id: string }) {
  const t = useT();
  const { text, link, item, itemError, reading, busy, progress, error } = useGithubStart(id);
  const cloneDir = useStore((s) => s.settings.clone_dir ?? "");
  // Read again when the folder for clones changes: it says where this one goes
  const readWith = useRef(cloneDir);
  useEffect(() => {
    if (readWith.current === cloneDir) return;
    readWith.current = cloneDir;
    void readGithubLink(id);
  }, [id, cloneDir]);

  // ⏎ starts it as soon as it can be started
  const startRef = useRef<HTMLButtonElement>(null);
  const ready = !!link && !busy && !reading;
  useEffect(() => {
    if (ready) startRef.current?.focus({ preventScroll: true });
  }, [ready]);

  const changeFolder = async () => {
    const picked = await openDialog({ directory: true, multiple: false, title: t("settings.cloneDir") }).catch(() => null);
    if (typeof picked !== "string" || !picked) return;
    const store = useStore.getState();
    await store.saveSettings({ ...store.settings, clone_dir: picked });
  };
  const stage =
    progress &&
    t(progress.stage === "receiving" ? "draft.githubReceiving" : progress.stage === "resolving" ? "draft.githubResolving" : "draft.githubCheckingOut");

  return (
    <>
      <Header label={link ? `${link.owner}/${link.repo}` : text} back={t("draft.githubBack")} onBack={busy ? undefined : () => clearGithubLink(id)} />
      <div className="flex flex-col gap-2 px-1">
        {!link && !error && <p className="m-0 text-muted-foreground">{t("draft.sourceLoading")}</p>}
        {link && (
          <>
            <TargetRow target={link.target} title={item?.title} />
            {itemError && <p className="m-0 whitespace-pre-wrap text-muted-foreground">{t("draft.githubItemError", { error: itemError })}</p>}
            <div className="flex min-w-0 items-center gap-1.5">
              <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 grow truncate font-mono text-muted-foreground" title={link.existing ?? link.dest}>
                {link.existing ?? link.dest_label}
              </span>
              {link.existing ? (
                <span className="shrink-0 text-muted-foreground">{t("draft.githubHere")}</span>
              ) : (
                !busy &&
                inTauri && (
                  <button
                    type="button"
                    onClick={() => void changeFolder()}
                    className="shrink-0 rounded-md px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    {t("draft.githubChangeFolder")}
                  </button>
                )
              )}
            </div>
          </>
        )}
        {busy && (
          <p role="status" className="m-0 flex items-center gap-1.5 text-muted-foreground">
            <Spinner className="size-3" />
            {busy === "cloning" ? (stage ?? t("draft.githubCloning")) : t("draft.githubPreparing")}
            {progress && <span className="font-mono tabular">{progress.percent}%</span>}
          </p>
        )}
        {error && <p className="m-0 whitespace-pre-wrap text-error">{error}</p>}
        {(link || busy) && (
          <div className="flex justify-end gap-2 pb-1">
            {busy === "cloning" ? (
              <button key="cancel" type="button" onClick={() => cancelGithubClone(id)} className={SECONDARY}>
                {t("draft.githubCancel")}
              </button>
            ) : (
              <button key="start" ref={startRef} type="button" onClick={() => void startFromGithub(id)} disabled={!!busy || reading} className={PRIMARY}>
                {link?.existing ? t("draft.githubUse") : t("draft.githubClone")}
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}

/** The lists open on the repository the draft's folder is a clone of, else on the person's repositories */
function Browse({ id, folder }: { id: string; folder: string }) {
  const t = useT();
  const [current, setCurrent] = useState<string | null | undefined>(undefined);
  const [repo, setRepo] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const done = (name: string | null) => {
      if (!alive) return;
      setCurrent(name);
      setRepo(name);
    };
    api.githubRepoOf(folder).then(done, () => done(null));
    return () => {
      alive = false;
    };
  }, [folder]);
  if (current === undefined) return <p className="m-0 px-1 py-1 text-muted-foreground">{t("draft.sourceLoading")}</p>;
  if (repo) return <RepoContents key={repo} id={id} repo={repo} current={repo === current} onBack={() => setRepo(null)} />;
  return <RepoList id={id} onPick={setRepo} />;
}

export function GithubPicker({ id, repo, disabled }: { id: string; repo: string; disabled: boolean }) {
  const t = useT();
  const { open, text, busy, progress, error } = useGithubStart(id);
  return (
    <Popover open={open} onOpenChange={(o) => openGithub(id, o)}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className="relative flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 data-[state=open]:bg-accent"
        >
          {busy ? <Spinner className="size-3" /> : error ? <CircleAlert className="size-3 text-error" aria-hidden /> : <GithubLogo className="size-3" />}
          {busy ? t(busy === "cloning" ? "draft.githubCloning" : "draft.githubPreparing") : error ? t("draft.githubFailed") : "GitHub"}
          {progress?.stage === "receiving" && <span className="font-mono tabular">{progress.percent}%</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent
        inset="compact"
        side="top"
        align="start"
        sideOffset={6}
        // An issue's text was just put in the message box, which is where the person goes on
        onCloseAutoFocus={(e) => document.activeElement instanceof HTMLTextAreaElement && e.preventDefault()}
        className="z-[58] w-[28rem] max-w-[calc(100vw-2rem)] text-xs"
      >
        <div className="flex flex-col gap-1.5">{text ? <LinkDetails id={id} /> : <Browse id={id} folder={repo} />}</div>
      </PopoverContent>
    </Popover>
  );
}

/** After a clone: offer to keep the command that installs its dependencies as the repository's setup */
export function GithubSetupRow({ id, repo }: { id: string; repo: string }) {
  const t = useT();
  const { suggest, error } = useGithubStart(id);
  if (!suggest || suggest.repo !== repo) return null;
  return (
    <div role="group" aria-label={t("draft.githubSetup")} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1.5 py-1 text-xs">
      <span className="text-muted-foreground">{t("draft.githubSetup")}</span>
      <code className="font-mono select-text">{suggest.command}</code>
      <span className="ml-auto flex shrink-0 gap-1">
        <button type="button" onClick={() => dismissSetup(id)} className="h-6 rounded-md px-2 text-muted-foreground hover:bg-accent hover:text-foreground">
          {t("draft.githubSetupSkip")}
        </button>
        <button type="button" onClick={() => void acceptSetup(id)} className="h-6 rounded-md border border-input px-2 hover:bg-accent">
          {t("draft.githubSetupAdd")}
        </button>
      </span>
      {error && <p className="m-0 w-full whitespace-pre-wrap text-error">{error}</p>}
    </div>
  );
}
