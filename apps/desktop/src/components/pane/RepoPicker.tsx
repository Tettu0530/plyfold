// Repository picker: recent repositories plus completion of folders continuing the input, or a GitHub link to clone
//   ↑↓ to select, Tab to descend into that folder (keeps completing), ⏎ to confirm.
//   Right after descending nothing is selected: ⏎ confirms that folder itself, and ↑↓ start selecting inside it
import { computerOf, markFor, plainOf } from "@/lib/computerMark";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Folder, FolderOpen, GitBranch } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { PLAIN_TEXT } from "@/lib/fields";
import { api, inTauri } from "@/lib/api";
import { baseName } from "@/lib/paths";
import type { DirCandidate } from "@/lib/types";
import { cn } from "@/lib/utils";
import { clearGithubLink, isGithubLink, setGithubText, startFromGithub, useGithubStart } from "@/state/githubStart";
import { useStore, isListedRecord } from "@/state/store";
import { GithubLogo } from "../icons";
import { Keys } from "../Keys";
import { GithubDetails } from "./GithubPicker";
import { isImeKey } from "@/lib/keys";
import { useT } from "@/i18n";
import { isMac, isWindows } from "@/lib/platform";

/** Recent repositories: session repositories, newest first (deduplicated; used by a session, so treated as git repositories) */
function useRecent(current: string): DirCandidate[] {
  const pc = computerOf(current);
  const records = useStore((s) => s.records);
  return useMemo(() => {
    const seen = new Set<string>();
    const out: DirCandidate[] = [];
    const list = Object.values(records)
      .filter((r) => isListedRecord(r) && computerOf(r.id) === pc)
      .sort((a, b) => b.updated_at - a.updated_at);
    // The current value is already in the input, so don't list it
    seen.add(current);
    for (const record of list) {
      const p = record.repo_path;
      if (!p || seen.has(p)) continue;
      seen.add(p);
      out.push({ path: p, name: baseName(p), git: true });
    }
    return out.slice(0, 6);
  }, [records, current, pc]);
}

/** `linkFor` is the draft a GitHub link may be given for; without it, only folders are taken */
export function RepoPicker({ value, onPick, linkFor, onLinked }: { value: string; onPick: (path: string) => void; linkFor?: string; onLinked?: () => void }) {
  const t = useT();
  const github = useGithubStart(linkFor ?? "");
  const link = linkFor ? github.text : "";
  // What is typed and shown is the path as its own computer knows it
  const pc = computerOf(value);
  const onIt = (path: string) => (pc ? markFor(pc, path) : path);
  const [query, setQuery] = useState(plainOf(value));
  const [dirs, setDirs] = useState<DirCandidate[]>([]);
  const [active, setActive] = useState(0);
  // Just descended with Tab: no row is selected until ↑↓ is pressed or the text changes
  const [descended, setDescended] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const recent = useRecent(value);
  const touched = query !== plainOf(value);

  // When the input changes, wait a moment before fetching completions
  useEffect(() => {
    if (!inTauri || !touched) {
      setDirs([]);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      void api
        .completeDirs(pc ? markFor(pc, query) : query)
        .then((d) => alive && setDirs(d))
        .catch(() => alive && setDirs([]));
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query, touched, pc]);

  // Right after opening, only recent ones. Once typing starts, list recent ones whose name contains the text, plus completions
  const q = baseName(query).toLowerCase();
  const recentShown = touched ? recent.filter((r) => plainOf(r.path) !== query && r.name.toLowerCase().includes(q)).slice(0, 3) : recent;
  const rows = [
    ...recentShown.map((r) => ({ ...r, recent: true })),
    ...dirs.filter((d) => !recentShown.some((r) => r.path === d.path)).map((d) => ({ ...d, recent: false })),
  ];
  const cur = descended ? -1 : Math.min(active, Math.max(0, rows.length - 1));

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-row="${cur}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cur]);

  const start = async () => {
    if (linkFor && (await startFromGithub(linkFor))) onLinked?.();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isImeKey(e)) return;
    if (link) {
      if (e.key === "Enter") {
        e.preventDefault();
        void start();
      }
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (descended) {
        setDescended(false);
        setActive(e.key === "ArrowDown" ? 0 : Math.max(0, rows.length - 1));
      } else if (rows.length) setActive((cur + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
    } else if (e.key === "Tab" && !e.shiftKey && rows[cur]) {
      // Descend into that folder
      e.preventDefault();
      setDescended(true);
      setQuery(`${plainOf(rows[cur].path)}/`);
    } else if (e.key === "Tab" && !e.shiftKey && descended) {
      // Nothing is selected, so there is nothing to descend into: stay in the input
      e.preventDefault();
    } else if (e.key === "Enter") {
      e.preventDefault();
      // If no candidate was selected while typing, confirm with the typed value
      const pick = descended || (touched && dirs.length === 0 && recentShown.length === 0) ? onIt(query) : (rows[cur]?.path ?? onIt(query));
      onPick(pick.replace(/\/+$/, "") || pick);
    }
  };

  // The system's folder chooser (Finder, File Explorer), starting from the folder in the input when it is a full path
  const browse = async () => {
    const from = query.replace(/\/+$/, "");
    const picked = await openDialog({
      directory: true,
      multiple: false,
      title: t("draft.browseTitle"),
      defaultPath: from.startsWith("/") || /^[A-Za-z]:[\\/]/.test(from) ? from : undefined,
    }).catch(() => null);
    if (typeof picked !== "string" || !picked) return;
    if (linkFor) clearGithubLink(linkFor);
    onPick(picked);
  };
  const browseLabel = t(isMac ? "draft.browseMac" : isWindows ? "draft.browseWindows" : "draft.browseLinux");

  return (
    <div className="flex flex-col gap-1">
      <div className="flex gap-1">
        <input
          aria-label={t(linkFor ? "draft.repoPathOrLink" : "draft.repoPath")}
          {...PLAIN_TEXT}
          role="combobox"
          aria-expanded={!link && rows.length > 0}
          aria-controls="repo-picker-list"
          aria-activedescendant={!link && rows[cur] ? `repo-row-${cur}` : undefined}
          autoFocus
          spellCheck={false}
          value={link || query}
          disabled={!!link && !!github.busy}
          onChange={(e) => {
            if (linkFor && isGithubLink(e.target.value)) return setGithubText(linkFor, e.target.value);
            if (linkFor && link) clearGithubLink(linkFor);
            setDescended(false);
            setQuery(e.target.value);
          }}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={onKeyDown}
          placeholder={linkFor ? "~/projects/…  https://github.com/…" : "~/projects/…"}
          className="h-8 min-w-0 grow rounded-md border border-input bg-transparent px-2 font-mono text-xs outline-none focus:border-ring disabled:opacity-60"
        />
        {inTauri && !pc && !(link && github.busy) && (
          <button
            type="button"
            aria-label={browseLabel}
            title={browseLabel}
            onClick={() => void browse()}
            className="flex size-8 shrink-0 items-center justify-center rounded-md border border-input text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <FolderOpen className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
      {linkFor && link && <GithubDetails id={linkFor} onStart={() => void start()} />}
      {linkFor && !link && (!touched || !query) && (
        <p className="m-0 flex items-start gap-1.5 px-2 py-1 text-xs text-muted-foreground">
          <GithubLogo className="mt-0.5 size-3 shrink-0" />
          {t("draft.githubHint")}
        </p>
      )}
      {!link && rows.length > 0 && (
        <div ref={listRef} id="repo-picker-list" role="listbox" aria-label={t("draft.repoSuggestions")} className="max-h-64 overflow-y-auto">
          {rows.map((r, i) => {
            const Icon = r.git ? GitBranch : Folder;
            const head = (i === 0 && r.recent) || (!r.recent && (i === 0 || rows[i - 1].recent));
            return (
              <div key={`${r.recent ? "r" : "d"}:${r.path}`}>
                {head && <p className="px-2 pt-1.5 pb-0.5 text-xs text-muted-foreground">{r.recent ? t("draft.recent") : t("draft.folders")}</p>}
                <button
                  type="button"
                  role="option"
                  id={`repo-row-${i}`}
                  data-row={i}
                  aria-selected={i === cur}
                  onMouseMove={() => setActive(i)}
                  onClick={() => onPick(r.path)}
                  className={cn("flex h-8 w-full items-center gap-2 rounded-md px-2 text-left", i === cur && "bg-accent")}
                >
                  <Icon className={cn("size-3.5 shrink-0", r.git ? "text-foreground" : "text-muted-foreground")} aria-hidden />
                  <span className="shrink-0">{r.name}</span>
                  <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{plainOf(r.path)}</span>
                  {i === cur && (
                    <span className="ml-auto flex shrink-0 items-center gap-1 text-muted-foreground">
                      <Keys keys={["tab"]} />
                      <Keys keys={["enter"]} />
                    </span>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
