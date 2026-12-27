// A session's working folder as a file explorer: the whole tree, read a folder at a time, with git's mark on each
// changed file and folder. A file opens in the viewer beside it; dragging one onto an input attaches it.
import { ContextMenu } from "radix-ui";
import { CaseSensitive, ChevronRight, FileDiff, Folder, FolderOpen, Regex, Search, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { useT, type MessageKey } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { dropPathsAt, hoverPathsAt } from "@/lib/drop";
import { groupByFile, matchSegments } from "@/lib/contentSearch";
import { changedEntries, changedFolders, folderEntries, stateMap, type ExplorerEntry } from "@/lib/explorer";
import { isWindows } from "@/lib/platform";
import type { ContentMatch, ContentSearch, DirEntry, FileHit, GitFileState } from "@/lib/types";
import { cn } from "@/lib/utils";
import { MIN_QUERY } from "@/state/find";
import { MENU_ITEM } from "../SessionMenu";
import { Segmented } from "../Segmented";
import { FileKindIcon } from "./fileIcon";

const INDENT_PX = 12;
const DRAG_START_PX = 4;

export const STATE_MARK: Record<GitFileState, { letter: string; className: string; label: MessageKey }> = {
  modified: { letter: "M", className: "text-muted-foreground", label: "diff.badgeModified" },
  renamed: { letter: "R", className: "text-muted-foreground", label: "diff.badgeRenamed" },
  added: { letter: "A", className: "text-working", label: "diff.badgeAdded" },
  untracked: { letter: "U", className: "text-working", label: "pane.fileUntracked" },
  deleted: { letter: "D", className: "text-error", label: "diff.badgeDeleted" },
  conflict: { letter: "C", className: "text-error", label: "pane.fileConflict" },
};

const absOf = (base: string, rel: string) => `${base.replace(/[\\/]+$/, "")}/${rel}`;

/** Drag a file row onto an input to attach it. Returns the pointer handlers and whether a drag just ended (to skip
 * the click that follows) */
function useFileDrag(paths: () => string[], label: string) {
  const start = useRef<{ x: number; y: number } | null>(null);
  const ghost = useRef<HTMLDivElement | null>(null);
  const dragged = useRef(false);
  const end = () => {
    ghost.current?.remove();
    ghost.current = null;
    start.current = null;
  };
  useEffect(() => end, []);
  return {
    dragged,
    onPointerDown: (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      start.current = { x: e.clientX, y: e.clientY };
      dragged.current = false;
    },
    onPointerMove: (e: React.PointerEvent) => {
      const s = start.current;
      if (!s) return;
      if (!ghost.current) {
        if (Math.hypot(e.clientX - s.x, e.clientY - s.y) < DRAG_START_PX) return;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        const g = document.createElement("div");
        g.textContent = label;
        g.className = "pointer-events-none fixed z-[90] rounded-md border bg-popover px-2 py-1 font-mono text-xs text-popover-foreground shadow-md";
        document.body.appendChild(g);
        ghost.current = g;
        dragged.current = true;
      }
      ghost.current.style.left = `${e.clientX + 12}px`;
      ghost.current.style.top = `${e.clientY + 8}px`;
      hoverPathsAt({ x: e.clientX, y: e.clientY });
    },
    onPointerUp: (e: React.PointerEvent) => {
      if (ghost.current) dropPathsAt({ x: e.clientX, y: e.clientY }, paths());
      hoverPathsAt(null);
      end();
    },
    onPointerCancel: () => {
      hoverPathsAt(null);
      end();
    },
  };
}

function Mark({ state }: { state: GitFileState | null }) {
  const t = useT();
  if (!state) return null;
  const m = STATE_MARK[state];
  return (
    <span title={t(m.label)} className={cn("w-3 shrink-0 text-center font-mono text-xs", m.className)}>
      {m.letter}
      <span className="sr-only"> {t(m.label)}</span>
    </span>
  );
}

function FileMenu({ base, rel, children }: { base: string; rel: string; children: React.ReactNode }) {
  const t = useT();
  const abs = absOf(base, rel);
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className="z-[80] flex min-w-44 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground shadow-md">
          {inTauri && (
            <ContextMenu.Item className={MENU_ITEM} onSelect={() => void api.openFileInEditor(abs).catch(() => {})}>
              {t("pane.openFile")}
            </ContextMenu.Item>
          )}
          {inTauri && (
            <ContextMenu.Item className={MENU_ITEM} onSelect={() => void api.revealFile(abs).catch(() => {})}>
              {t(isWindows ? "pane.revealWindows" : "pane.revealMac")}
            </ContextMenu.Item>
          )}
          <ContextMenu.Item className={MENU_ITEM} onSelect={() => void navigator.clipboard.writeText(abs)}>
            {t("pane.copyPath")}
          </ContextMenu.Item>
          <ContextMenu.Item className={MENU_ITEM} onSelect={() => void navigator.clipboard.writeText(rel)}>
            {t("pane.copyRelativePath")}
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

function Row({
  entry,
  depth,
  base,
  open,
  selected,
  onToggle,
  onPick,
}: {
  entry: ExplorerEntry;
  depth: number;
  base: string;
  open: boolean;
  selected: boolean;
  onToggle: () => void;
  onPick: () => void;
}) {
  const t = useT();
  const drag = useFileDrag(() => [absOf(base, entry.rel)], entry.name);
  const deleted = entry.state === "deleted";
  const FolderIcon = open ? FolderOpen : Folder;
  const row = (
    <button
      type="button"
      role="treeitem"
      aria-expanded={entry.dir ? open : undefined}
      aria-selected={entry.dir ? undefined : selected}
      title={entry.rel}
      onPointerDown={entry.dir || deleted ? undefined : drag.onPointerDown}
      onPointerMove={entry.dir || deleted ? undefined : drag.onPointerMove}
      onPointerUp={entry.dir || deleted ? undefined : drag.onPointerUp}
      onPointerCancel={entry.dir || deleted ? undefined : drag.onPointerCancel}
      onClick={() => {
        if (drag.dragged.current) {
          drag.dragged.current = false;
          return;
        }
        if (entry.dir) onToggle();
        else onPick();
      }}
      style={{ paddingLeft: 8 + depth * INDENT_PX }}
      className={cn(
        "flex h-6 w-full shrink-0 items-center gap-1.5 rounded-md pr-2 text-left hover:bg-accent",
        selected && "bg-muted",
        entry.ignored && "opacity-60",
      )}
    >
      {entry.dir ? (
        <ChevronRight className={cn("size-3 shrink-0 text-muted-foreground", open && "rotate-90")} aria-hidden />
      ) : (
        <span className="size-3 shrink-0" aria-hidden />
      )}
      {entry.dir ? <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /> : <FileKindIcon path={entry.name} />}
      <span
        className={cn(
          "min-w-0 grow truncate font-mono text-xs",
          deleted && "text-muted-foreground line-through",
          entry.dir && entry.state && !deleted && "text-foreground",
        )}
      >
        {entry.name}
      </span>
      {entry.dir ? (
        entry.state && !deleted ? (
          <span title={t(STATE_MARK[entry.state].label)} className={cn("size-1.5 shrink-0 rounded-full bg-current", STATE_MARK[entry.state].className)} />
        ) : null
      ) : (
        <Mark state={entry.state} />
      )}
    </button>
  );
  return entry.dir || deleted ? (
    row
  ) : (
    <FileMenu base={base} rel={entry.rel}>
      {row}
    </FileMenu>
  );
}

export function FileExplorer({
  base,
  refreshVersion,
  selected,
  onPick,
}: {
  base: string;
  /** Changes when files may have changed (a tool ran, the turn ended) */
  refreshVersion: string | number;
  selected: string | null;
  /** A file was picked; `line` when it was picked from a content search hit */
  onPick: (rel: string, state: GitFileState | null, line?: number) => void;
}) {
  const t = useT();
  const searchId = useId();
  const [states, setStates] = useState<Map<string, GitFileState>>(new Map());
  const [folders, setFolders] = useState<Record<string, DirEntry[] | null>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [changedOnly, setChangedOnly] = useState(false);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<FileHit[] | null>(null);
  const [mode, setMode] = useState<SearchMode>("name");
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [found, setFound] = useState<ContentResult | null>(null);
  const [picked, setPicked] = useState<{ path: string; line: number } | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  const loadFolder = useCallback(
    (rel: string) =>
      api.listDir(base, rel).then(
        (entries) => setFolders((f) => ({ ...f, [rel]: entries })),
        // A folder that is gone (deleted) still shows what git says was in it
        () => setFolders((f) => ({ ...f, [rel]: [] })),
      ),
    [base],
  );

  // Read the states and every open folder again whenever files may have changed, and when the window comes back
  useEffect(() => {
    let alive = true;
    const refresh = () => {
      void api.fileStates(base).then(
        (s) => alive && setStates(stateMap(s)),
        () => alive && setStates(stateMap([])),
      );
      for (const rel of ["", ...openRef.current]) void loadFolder(rel);
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      alive = false;
      window.removeEventListener("focus", refresh);
    };
  }, [base, refreshVersion, loadFolder]);

  useEffect(() => {
    const needle = q.trim();
    if (!needle || mode !== "name") {
      setHits(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      void api.searchFiles(base, needle, false).then(
        (h) => alive && setHits(h.filter((x) => !x.directory)),
        () => alive && setHits([]),
      );
    }, 120);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [base, q, mode]);

  // Contents: searched in Rust once typing pauses. Leading and trailing spaces count (they may be what is looked for)
  useEffect(() => {
    if (mode !== "content" || q.trim().length < MIN_QUERY) {
      setFound(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      setFound((f) => ({ query: q, search: f?.search ?? null, error: null, busy: true }));
      void api.searchContents(searchId, base, q, regex, caseSensitive).then(
        (search) => alive && setFound({ query: q, search, error: null, busy: false }),
        (e) => alive && setFound({ query: q, search: null, error: String(e), busy: false }),
      );
    }, CONTENT_DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [base, q, mode, regex, caseSensitive, searchId, refreshVersion]);

  const toggle = (rel: string) => {
    const next = new Set(open);
    if (next.has(rel)) next.delete(rel);
    else {
      next.add(rel);
      if (!changedOnly && folders[rel] === undefined) void loadFolder(rel);
    }
    setOpen(next);
  };

  const openFolders = useMemo(() => (changedOnly ? changedFolders(states) : open), [changedOnly, states, open]);
  const entriesOf = (rel: string): ExplorerEntry[] | null => {
    if (changedOnly) return changedEntries(rel, states);
    const onDisk = folders[rel];
    return onDisk === undefined ? null : folderEntries(rel, onDisk ?? [], states);
  };

  const rows: React.ReactNode[] = [];
  const walk = (rel: string, depth: number) => {
    const entries = entriesOf(rel);
    if (!entries) return;
    for (const e of entries) {
      const isOpen = e.dir && openFolders.has(e.rel);
      rows.push(
        <Row
          key={e.rel}
          entry={e}
          depth={depth}
          base={base}
          open={isOpen}
          selected={e.rel === selected}
          onToggle={() => (changedOnly ? undefined : toggle(e.rel))}
          onPick={() => onPick(e.rel, e.state)}
        />,
      );
      if (isOpen) walk(e.rel, depth + 1);
    }
  };
  walk("", 0);

  const searching = q !== "" || mode === "content";
  return (
    <div className="flex min-h-0 grow flex-col">
      <div className="flex shrink-0 items-center gap-1 px-2 pt-2 pb-1">
        <div className="relative min-w-0 grow">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input
            aria-label={t(mode === "content" ? "pane.filesSearchContents" : "pane.filesSearch")}
            placeholder={t(mode === "content" ? "pane.filesSearchContents" : "pane.filesSearch")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="h-7 w-full rounded-md border border-input bg-transparent pr-7 pl-7 text-xs outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
          />
          {q && (
            <button
              type="button"
              aria-label={t("pane.filesSearchClear")}
              onClick={() => setQ("")}
              className="absolute top-1/2 right-1 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" aria-hidden />
            </button>
          )}
        </div>
        <button
          type="button"
          aria-pressed={changedOnly}
          aria-label={t("pane.filesChangedOnly")}
          title={t("pane.filesChangedOnly")}
          onClick={() => setChangedOnly((v) => !v)}
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent",
            changedOnly ? "bg-muted text-foreground" : "text-muted-foreground",
          )}
        >
          <FileDiff className="size-3.5" aria-hidden />
        </button>
        {states.size > 0 && <span className="shrink-0 px-1 font-mono text-xs text-muted-foreground tabular">{states.size}</span>}
      </div>
      {searching && (
        <div className="flex shrink-0 items-center gap-1 px-2 pb-1">
          <Segmented<SearchMode>
            label={t("pane.filesSearchMode")}
            value={mode}
            options={[
              { value: "name", label: t("pane.filesSearchName") },
              { value: "content", label: t("pane.filesSearchContent") },
            ]}
            onChange={setMode}
          />
          <span className="grow" />
          {mode === "content" && (
            <>
              <Toggle label={t("pane.searchCase")} pressed={caseSensitive} onClick={() => setCaseSensitive((v) => !v)}>
                <CaseSensitive className="size-3.5" aria-hidden />
              </Toggle>
              <Toggle label={t("pane.searchRegex")} pressed={regex} onClick={() => setRegex((v) => !v)}>
                <Regex className="size-3.5" aria-hidden />
              </Toggle>
            </>
          )}
        </div>
      )}
      {mode === "content" && found ? (
        <ContentResults
          base={base}
          result={found}
          regex={regex}
          picked={picked}
          onPick={(m) => {
            setPicked({ path: m.path, line: m.line });
            onPick(m.path, states.get(m.path) ?? null, m.line);
          }}
        />
      ) : hits ? (
        <div role="listbox" aria-label={t("pane.files")} className="flex min-h-0 grow flex-col overflow-y-auto px-1 pb-2">
          {hits.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t("pane.filesNoMatch")}</p>}
          {hits.map((h) => (
            <SearchHit key={h.path} hit={h} base={base} state={states.get(h.path) ?? null} selected={h.path === selected} onPick={onPick} />
          ))}
        </div>
      ) : (
        <div role="tree" aria-label={t("pane.files")} className="flex min-h-0 grow flex-col overflow-y-auto px-1 pb-2">
          {changedOnly && states.size === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t("pane.filesNoChanges")}</p>}
          {rows}
        </div>
      )}
    </div>
  );
}

type SearchMode = "name" | "content";

const CONTENT_DEBOUNCE_MS = 250;

/** The latest content search: its results (kept while the next one runs) or why it failed */
interface ContentResult {
  query: string;
  search: ContentSearch | null;
  error: string | null;
  busy: boolean;
}

function Toggle({ label, pressed, onClick, children }: { label: string; pressed: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent",
        pressed ? "bg-muted text-foreground" : "text-muted-foreground",
      )}
    >
      {children}
    </button>
  );
}

/** Content search hits, by file: the file's name, then each matching line with its number */
function ContentResults({
  base,
  result,
  regex,
  picked,
  onPick,
}: {
  base: string;
  result: ContentResult;
  regex: boolean;
  picked: { path: string; line: number } | null;
  onPick: (m: ContentMatch) => void;
}) {
  const t = useT();
  const groups = useMemo(() => groupByFile(result.search?.matches ?? []), [result.search]);
  const count = result.search?.matches.length ?? 0;
  return (
    <div role="list" aria-label={t("pane.filesSearchContents")} aria-busy={result.busy} className="flex min-h-0 grow flex-col overflow-y-auto px-1 pb-2">
      {result.error ? (
        <p className="px-2 py-1 text-xs whitespace-pre-wrap text-error">{t(regex ? "pane.searchBadRegex" : "pane.searchFailed", { error: result.error })}</p>
      ) : result.search === null ? (
        <p className="px-2 py-1 text-xs text-muted-foreground">{t("search.searching")}</p>
      ) : count === 0 ? (
        <p className="px-2 py-1 text-xs text-muted-foreground">{t(result.busy ? "search.searching" : "pane.filesNoMatch")}</p>
      ) : (
        <p className={cn("px-2 py-1 text-xs text-muted-foreground tabular", result.busy && "opacity-60")}>
          {result.search.capped ? t("pane.searchCapped", { count }) : t("pane.searchCount", { count, files: groups.length })}
        </p>
      )}
      {groups.map((g) => (
        <div key={g.path} role="listitem" className="flex flex-col">
          <FileMenu base={base} rel={g.path}>
            <button
              type="button"
              title={g.path}
              onClick={() => onPick(g.matches[0])}
              className="flex h-6 w-full shrink-0 items-center gap-1.5 rounded-md px-2 text-left hover:bg-accent"
            >
              <FileKindIcon path={g.path} />
              <PathLabel path={g.path} />
            </button>
          </FileMenu>
          {g.matches.map((m) => {
            const on = picked?.path === m.path && picked.line === m.line;
            return (
              <button
                key={m.line}
                type="button"
                aria-current={on || undefined}
                aria-label={t("pane.searchHit", { path: m.path, line: m.line, text: m.text })}
                onClick={() => onPick(m)}
                className={cn("flex h-6 w-full shrink-0 items-center gap-2 rounded-md pr-2 pl-6 text-left hover:bg-accent", on && "bg-muted")}
              >
                <span className="w-8 shrink-0 text-right font-mono text-xs text-muted-foreground tabular">{m.line}</span>
                <span className="min-w-0 grow truncate font-mono text-xs whitespace-pre">
                  {matchSegments(m.text, m.ranges).map((seg, i) =>
                    seg.hit ? (
                      <mark key={i} className="rounded-sm bg-foreground/20 text-foreground">
                        {seg.text}
                      </mark>
                    ) : (
                      <span key={i} className="text-muted-foreground">
                        {seg.text}
                      </span>
                    ),
                  )}
                </span>
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** A file's name, then its folder dimmed */
function PathLabel({ path }: { path: string }) {
  const slash = path.lastIndexOf("/");
  return (
    <span className="flex min-w-0 grow items-baseline gap-1.5 font-mono text-xs">
      <span className="shrink-0 truncate">{slash >= 0 ? path.slice(slash + 1) : path}</span>
      {slash >= 0 && <span className="min-w-0 truncate text-muted-foreground">{path.slice(0, slash)}</span>}
    </span>
  );
}

function SearchHit({
  hit,
  base,
  state,
  selected,
  onPick,
}: {
  hit: FileHit;
  base: string;
  state: GitFileState | null;
  selected: boolean;
  onPick: (rel: string, state: GitFileState | null) => void;
}) {
  const name = hit.path.split("/").pop() ?? hit.path;
  const { dragged, ...dragHandlers } = useFileDrag(() => [hit.abs], name);
  return (
    <FileMenu base={base} rel={hit.path}>
      <button
        type="button"
        role="option"
        aria-selected={selected}
        title={hit.path}
        {...dragHandlers}
        onClick={() => {
          if (dragged.current) {
            dragged.current = false;
            return;
          }
          onPick(hit.path, state);
        }}
        className={cn("flex h-6 w-full shrink-0 items-center gap-1.5 rounded-md px-2 text-left hover:bg-accent", selected && "bg-muted")}
      >
        <FileKindIcon path={hit.path} />
        <PathLabel path={hit.path} />
        <Mark state={state} />
      </button>
    </FileMenu>
  );
}
