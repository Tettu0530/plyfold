import { ArrowLeft, ExternalLink, GitCommitHorizontal, GitMerge, GitPullRequest, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { api } from "@/lib/api";
import { parsePatch, toSplit, type FilePatch, type PatchLine } from "@/lib/patch";
import type { Diff, FileStat, GitHistory, WtStatus } from "@/lib/types";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useVirtualRange } from "@/lib/virtual";
import { useT, type MessageKey } from "@/i18n";
import { diffSessionOf, gitSessionOf, isDiff, isSessionDiff, useIsGitFolder, useStore } from "@/state/store";
import { Num, ROW, Unified } from "../PatchLines";
import { Segmented } from "../Segmented";
import { GitPanel, useGitInfo } from "./GitMenu";
import { GitHistoryView } from "./GitHistory";
import { PaneActions } from "./PaneActions";

type View = "unified" | "split";

const BADGE: Record<FilePatch["status"], { letter: string; className: string; label: MessageKey }> = {
  added: { letter: "A", className: "text-working", label: "diff.badgeAdded" },
  deleted: { letter: "D", className: "text-error", label: "diff.badgeDeleted" },
  modified: { letter: "M", className: "text-muted-foreground", label: "diff.badgeModified" },
  renamed: { letter: "R", className: "text-muted-foreground", label: "diff.badgeRenamed" },
};

/** Below this pane width the Git pane shows one column: the list, or one file's diff */
export const NARROW_PX = 720;

const SECTION_DEFAULT = 260;
const SECTION_MIN = 72;
const SECTION_KEY = "plyfold.gitSectionHeight";

/** A size remembered on this machine (a viewer convenience, so local storage is enough) */
function useStoredSize(key: string, fallback: number): [number, (v: number) => void] {
  const [v, setV] = useState(() => {
    try {
      const n = Number(localStorage.getItem(key));
      return n > 0 ? n : fallback;
    } catch {
      return fallback;
    }
  });
  const set = (n: number) => {
    const r = Math.round(Math.max(SECTION_MIN, n));
    setV(r);
    try {
      localStorage.setItem(key, String(r));
    } catch {
      // Not remembered, still applied
    }
  };
  return [v, set];
}

/** The element's height, watched again whenever `key` changes (the list is a different element in each layout) */
function useHeight(ref: React.RefObject<HTMLElement | null>, key: string) {
  const [h, setH] = useState(600);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setH(el.clientHeight));
    setH(el.clientHeight);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, key]);
  return h;
}

/** The divider between the Git section and the file list: drag, arrow keys to nudge, double-click or Enter to reset */
function RowResizer({ height, onChange }: { height: number; onChange: (h: number) => void }) {
  const t = useT();
  const drag = useRef<{ top: number } | null>(null);
  const [active, setActive] = useState(false);
  const end = () => {
    drag.current = null;
    document.body.classList.remove("resizing");
    setActive(false);
  };
  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={t("diff.resizeSection")}
      aria-valuenow={height}
      title={t("diff.resizeColumnHint")}
      tabIndex={0}
      onPointerDown={(e) => {
        e.preventDefault();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic events have no capturable pointer
        }
        drag.current = { top: e.currentTarget.parentElement?.getBoundingClientRect().top ?? 0 };
        document.body.classList.add("resizing");
        setActive(true);
      }}
      onPointerMove={(e) => drag.current && onChange(e.clientY - drag.current.top)}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => onChange(SECTION_DEFAULT)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 8;
        if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          onChange(height + (e.key === "ArrowUp" ? -step : step));
        } else if (e.key === "Enter") onChange(SECTION_DEFAULT);
      }}
      className="group relative z-10 -my-1 flex h-2 shrink-0 cursor-row-resize items-center outline-none"
    >
      <span
        aria-hidden
        className={cn(
          "h-px w-full bg-border transition-colors duration-150 group-hover:bg-foreground/25 group-focus-visible:bg-foreground/25",
          active && "bg-foreground/25",
        )}
      />
    </div>
  );
}

export function useWidth(ref: React.RefObject<HTMLElement | null>) {
  const [w, setW] = useState(1000);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    setW(el.clientWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

type FileRow = { stat: FileStat; patch: FilePatch | undefined };

/**
 * The Git and diff-only tabs share the same responsive file list and diff viewer.
 */
export function GitPane({ index, id }: { index: number; id: string }) {
  const t = useT();
  const diffOnly = isDiff(id);
  const sessionDiff = isSessionDiff(id);
  const sid = diffOnly ? diffSessionOf(id) : gitSessionOf(id);
  const record = useStore((s) => s.records[sid]);
  const focused = useStore((s) => s.focusedPane === index);
  const { focusPane, closeTab, bumpDiff } = useStore.getState();
  const diffVersion = useStore((s) => s.diffVersion);
  const pane = useRef<HTMLElement>(null);
  const width = useWidth(pane);
  const narrow = width < NARROW_PX;
  const [loaded, setLoaded] = useState<{ key: string; data: Diff | null; error: string | null }>();
  const [sel, setSel] = useState(0);
  // Narrow: whether a file's diff replaces the list
  const [reading, setReading] = useState(false);
  const [mode, setMode] = useState<View>("unified");
  const [tab, setTab] = useState<"changes" | "branch" | "history">("changes");
  const [branchInfo, setBranchInfo] = useState<{ base: string | null; branches: GitHistory["branches"] }>();
  const [branchError, setBranchError] = useState<string | null>(null);
  const [chosenTarget, setChosenTarget] = useState("");
  const [wt, setWt] = useState<WtStatus | null>(null);
  const status = record?.status;
  const busy = status === "working" || status === "awaiting_permission" || status === "starting" || status === "stalled";
  const git = useGitInfo(diffOnly ? "" : sid, busy);
  const [columnWidth, setColumnWidth] = useColumnWidth();
  const [gitHeight, setGitHeight] = useStoredSize(SECTION_KEY, SECTION_DEFAULT);
  const listBox = useRef<HTMLDivElement>(null);
  const listHeight = useHeight(listBox, `${narrow}:${reading}:${tab}`);
  // Keep room for a few files below, however the pane is sized
  const sectionHeight = Math.round(Math.max(SECTION_MIN, Math.min(gitHeight, listHeight - 120)));

  const isGit = useIsGitFolder(record?.repo_path);
  const canRead = !!record?.repo_path && !record.chat && !record.side_of && isGit;
  const targets = branchInfo?.branches.map((b) => ({ ...b, ref: `refs/${b.remote ? "remotes" : "heads"}/${b.name}` })) ?? [];
  const target =
    targets.find((b) => b.ref === chosenTarget) ??
    targets.find((b) => b.name === branchInfo?.base) ??
    targets.find((b) => !b.remote && (b.name === "main" || b.name === "master"));
  const targetRef = target?.ref;
  const diffKey = `${tab}:${targetRef ?? ""}`;
  const data = loaded?.key === diffKey ? loaded.data : null;
  const error = tab === "branch" && branchError ? branchError : loaded?.key === diffKey ? loaded.error : null;

  useEffect(() => {
    if (tab !== "branch" || !canRead) return;
    let alive = true;
    const refresh = () => {
      void api.diffBranches(sid).then(
        ([base, branches]) => {
          if (!alive) return;
          setBranchInfo({ base, branches });
          setBranchError(null);
        },
        (problem) => {
          if (alive) setBranchError(String(problem));
        },
      );
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      alive = false;
      window.removeEventListener("focus", refresh);
    };
  }, [canRead, diffVersion, sid, status, tab]);

  // On open, after worktree actions and status changes, when the window comes back, and every few seconds while the
  // agent works (it edits files mid-turn)
  useEffect(() => {
    if (!canRead || tab === "history" || (tab === "branch" && !targetRef)) return;
    let alive = true;
    let request = 0;
    const reload = () => {
      const current = ++request;
      const scope = tab === "branch" && targetRef ? ({ kind: "branch", target: targetRef } as const) : ({ kind: sessionDiff ? "session" : "working" } as const);
      void api.sessionDiff(sid, scope).then(
        (data) => {
          if (alive && request === current) {
            setLoaded((prev) =>
              prev && prev.key === diffKey && prev.error === null && prev.data && sameDiff(prev.data, data) ? prev : { key: diffKey, data, error: null },
            );
          }
        },
        (problem) => {
          if (alive && request === current) setLoaded({ key: diffKey, data: null, error: String(problem) });
        },
      );
      if (!diffOnly) {
        void api.worktreeStatus(sid).then(
          (value) => {
            if (alive && request === current) setWt(value);
          },
          () => {
            if (alive && request === current) setWt(null);
          },
        );
      }
    };
    reload();
    window.addEventListener("focus", reload);
    const timer = busy ? setInterval(reload, 5000) : undefined;
    return () => {
      alive = false;
      window.removeEventListener("focus", reload);
      if (timer) clearInterval(timer);
    };
  }, [sid, status, busy, diffVersion, tab, targetRef, diffOnly, diffKey, sessionDiff, canRead]);

  const files: FileRow[] = useMemo(() => {
    if (!data) return [];
    const byPath = new Map(parsePatch(data.patch).map((p) => [p.path, p]));
    // Counts come from the engine (--numstat); lines come from the patch
    return data.files.map((f) => ({ stat: f, patch: byPath.get(f.path) }));
  }, [data]);
  const total = files.reduce((a, f) => ({ add: a.add + f.stat.added, del: a.del + f.stat.removed }), { add: 0, del: 0 });

  // A conversation and a side chat have no repository, so there is no Git view for them. A pane opened before this
  // was checked (an older layout saved with one, say) says so rather than reading a folder that is not a repository
  if (!record || !canRead) {
    return (
      <section ref={pane} className="flex min-w-0 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
        <p>{record ? (isGit ? t("diff.noRepository") : t("diff.notGit")) : t("diff.sessionGone")}</p>
        <button type="button" onClick={() => closeTab(index, id)} className="rounded-md px-2 py-1 hover:bg-accent hover:text-foreground">
          {t("pane.closePane")}
        </button>
      </section>
    );
  }
  const r = record;
  const current = files[Math.min(sel, files.length - 1)];
  const emptyLabel =
    tab === "branch" && branchInfo && !target
      ? t(targets.length ? "diff.chooseComparisonBranch" : "diff.noComparisonBranches")
      : data && files.length === 0
        ? t(tab === "changes" && !sessionDiff ? "diff.noWorkingChanges" : "diff.noChanges")
        : null;
  const empty = emptyLabel ? <p className="p-4 text-xs text-muted-foreground">{emptyLabel}</p> : null;

  // The Git section above, the changed files below, each scrolling on its own; the divider between them moves
  const list = (
    <div ref={listBox} className="flex min-h-0 grow flex-col">
      {!diffOnly && (
        <>
          <section aria-label={t("pane.git")} style={{ height: sectionHeight }} className="shrink-0 overflow-y-auto px-2 pt-3 pb-3">
            <GitPanel key={sid} id={sid} git={git} busy={busy} title={r.title} />
          </section>
          <RowResizer height={sectionHeight} onChange={setGitHeight} />
        </>
      )}
      <div className="flex min-h-0 grow flex-col overflow-y-auto">
        <div className="flex h-10 shrink-0 items-center gap-2 px-4 text-xs">
          <span className="font-medium text-muted-foreground">
            {data ? t("diff.changedFilesCount", { count: files.length }) : error || emptyLabel ? t("diff.changedFilesLabel") : t("diff.loading")}
          </span>
          <span className="grow" />
          {data && (
            <span className="font-mono tabular">
              <span className="text-working">+{total.add}</span> <span className="text-error">−{total.del}</span>
            </span>
          )}
        </div>
        <FileList
          files={files}
          sel={narrow ? -1 : sel}
          onPick={(i) => {
            setSel(i);
            if (narrow) setReading(true);
          }}
        />
        {narrow && error && <p className="p-4 text-xs whitespace-pre-wrap text-error">{t("diff.loadFailed", { error })}</p>}
        {narrow && empty}
      </div>
    </div>
  );

  return (
    <section
      ref={pane}
      aria-label={t(diffOnly ? "diff.diffPaneLabel" : "diff.dialogLabel", { title: r.title })}
      onMouseDown={() => focusPane(index)}
      className={cn("@container flex min-w-0 flex-col", focused && "bg-white/[0.01]")}
    >
      <PaneActions slot={index} id={id}>
        {tab !== "history" && data && total.add + total.del > 0 && (
          <span className="shrink-0 px-1 font-mono text-xs tabular">
            <span className="text-working">+{total.add}</span> <span className="text-error">−{total.del}</span>
          </span>
        )}
      </PaneActions>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5">
        {sessionDiff ? (
          <span className="text-xs text-muted-foreground">{t("diff.sessionChanges")}</span>
        ) : (
          <Segmented<"changes" | "branch" | "history">
            label={t("diff.viewLabel")}
            className="flex-wrap"
            value={tab}
            onChange={(value) => {
              setReading(false);
              setSel(0);
              setTab(value);
            }}
            options={[
              { value: "changes", label: t("diff.workingChanges") },
              { value: "branch", label: t("diff.branchChanges") },
              ...(!diffOnly ? [{ value: "history" as const, label: t("diff.gitHistory") }] : []),
            ]}
          />
        )}
        {tab === "branch" && targets.length > 0 && (
          <label className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            {t("diff.comparisonBranch")}
            <select
              className="h-6 min-w-0 truncate rounded-md border bg-background px-1.5 text-foreground"
              value={targetRef ?? ""}
              onChange={(event) => {
                setReading(false);
                setSel(0);
                setChosenTarget(event.target.value);
              }}
            >
              {!targetRef && <option value="">{t("diff.gitChooseBranch")}</option>}
              {targets.map((b) => (
                <option key={b.ref} value={b.ref}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {tab === "history" ? (
        <GitHistoryView
          key={sid}
          id={sid}
          workspace={r.worktree_path ?? r.repo_path}
          sessionBranch={r.worktree_path ? r.branch : null}
          busy={busy}
          hasRemote={!!git.info?.remote_url}
          onChanged={bumpDiff}
        />
      ) : narrow ? (
        // One column: the list, or the picked file's diff in its place
        reading && current ? (
          <FileDiff file={current} mode="unified" onBack={() => setReading(false)} />
        ) : (
          list
        )
      ) : (
        <div className="flex min-h-0 grow">
          <div className="relative flex shrink-0" style={{ width: Math.min(columnWidth, Math.round(width * 0.6)) }}>
            <aside aria-label={t("diff.changedFilesLabel")} className="flex min-w-0 grow flex-col border-r">
              {list}
            </aside>
            <ColumnResizer width={columnWidth} onChange={setColumnWidth} />
          </div>
          <div className="flex min-w-0 grow flex-col">
            {error && <p className="p-4 text-xs whitespace-pre-wrap text-error">{t("diff.loadFailed", { error })}</p>}
            {empty}
            {current && <FileDiff file={current} mode={mode} onMode={setMode} />}
          </div>
        </div>
      )}

      {tab !== "history" && !diffOnly && wt && (
        <Actions
          key={sid}
          id={sid}
          title={r.title}
          status={wt}
          busy={busy}
          onDone={async () => {
            bumpDiff();
            void git.refresh();
          }}
        />
      )}
    </section>
  );
}

function FileList({ files, sel, onPick }: { files: FileRow[]; sel: number; onPick: (i: number) => void }) {
  const t = useT();
  return (
    <div role="listbox" aria-label={t("diff.filesLabel")} className="flex flex-col gap-0.5 px-2 pb-2">
      {files.map((f, i) => {
        const b = BADGE[f.patch?.status ?? (f.stat.untracked ? "added" : "modified")];
        return (
          <button
            key={f.stat.path}
            type="button"
            role="option"
            aria-selected={i === sel}
            onClick={() => onPick(i)}
            className={cn("flex h-7 w-full shrink-0 items-center gap-2 rounded-lg px-2 hover:bg-accent", i === sel && "bg-muted")}
          >
            <span title={t(b.label)} className={cn("w-4 shrink-0 font-mono text-xs font-medium", b.className)}>
              {b.letter}
            </span>
            <span className="min-w-0 grow truncate text-left font-mono text-xs" title={f.stat.path}>
              {f.stat.path}
            </span>
            <span className="flex shrink-0 gap-1.5 font-mono text-xs tabular">
              {f.stat.binary ? (
                <span className="text-muted-foreground">bin</span>
              ) : (
                <>
                  <span className="text-working">+{f.stat.added}</span>
                  <span className="text-error">−{f.stat.removed}</span>
                </>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** One file's diff: its path and counts, then the lines. With onBack (narrow), a way back to the list */
function FileDiff({ file, mode, onMode, onBack }: { file: FileRow; mode: View; onMode?: (v: View) => void; onBack?: () => void }) {
  const t = useT();
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (scrollEl) scrollEl.scrollTop = 0;
  }, [scrollEl, file.stat.path]);
  return (
    <div className="flex min-h-0 min-w-0 grow flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-2">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="flex h-7 shrink-0 items-center gap-1 rounded-md pr-2 pl-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            {t("diff.backToFiles")}
          </button>
        )}
        <span className={cn("min-w-0 truncate font-mono text-xs", !onBack && "pl-2")} title={file.stat.path}>
          {file.stat.path}
        </span>
        <span className="shrink-0 font-mono text-xs tabular">
          <span className="text-working">+{file.stat.added}</span> <span className="text-error">−{file.stat.removed}</span>
        </span>
        <span className="grow" />
        {onMode && (
          <Segmented<View>
            label={t("diff.viewLabel")}
            value={mode}
            onChange={onMode}
            options={[
              { value: "unified", label: t("diff.viewUnified") },
              { value: "split", label: t("diff.viewSplit") },
            ]}
          />
        )}
      </div>
      <div ref={setScrollEl} className="min-h-0 grow overflow-auto py-1 font-mono text-xs leading-5">
        {file.stat.binary || file.patch?.binary ? (
          <p className="px-4 py-2 text-muted-foreground">{t("diff.binaryFile")}</p>
        ) : !file.patch ? (
          <p className="px-4 py-2 text-muted-foreground">{t("diff.noPatchLines")}</p>
        ) : mode === "unified" ? (
          <Unified lines={file.patch.lines} scrollEl={scrollEl} />
        ) : (
          <Split lines={file.patch.lines} scrollEl={scrollEl} />
        )}
      </div>
    </div>
  );
}

const COLUMN_DEFAULT = 340;
const COLUMN_MIN = 260;
const COLUMN_KEY = "plyfold.gitColumnWidth";
const clampColumn = (w: number) => Math.round(Math.min(Math.max(w, COLUMN_MIN), Math.max(COLUMN_MIN, window.innerWidth * 0.6)));

/** The left column's width, remembered on this machine (a viewer convenience, so local storage is enough) */
export function useColumnWidth(key = COLUMN_KEY): [number, (w: number) => void] {
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [w, setW] = useState(() => {
    try {
      const v = Number(localStorage.getItem(key));
      return v > 0 ? clampColumn(v) : COLUMN_DEFAULT;
    } catch {
      return COLUMN_DEFAULT;
    }
  });
  const set = (v: number) => {
    const c = clampColumn(v);
    setW(c);
    // A drag reports many widths; write only the last one, once it settles
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      try {
        localStorage.setItem(key, String(c));
      } catch {
        // Not remembered, still applied
      }
    }, 200);
  };
  return [w, set];
}

/**
 * A column's edge: drag to resize, double-click or Enter for the default width, arrow keys to nudge. `edge` is the
 * side of the column it sits on: "right" for a column at the left of a pane, "left" for one at its right
 */
export function ColumnResizer({
  width,
  onChange,
  edge = "right",
  min = COLUMN_MIN,
  onReset,
  onActiveChange,
}: {
  width: number;
  onChange: (w: number) => void;
  edge?: "left" | "right";
  min?: number;
  /** What double-click and Enter do (the default: the default width) */
  onReset?: () => void;
  /** Told when a drag starts and ends (a caller that animates the width should not while dragging) */
  onActiveChange?: (active: boolean) => void;
}) {
  const t = useT();
  const drag = useRef<{ origin: number } | null>(null);
  const frame = useRef<number | null>(null);
  const pending = useRef<number | null>(null);
  const [active, setActive] = useState(false);
  const end = () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    if (drag.current && pending.current !== null) onChange(pending.current);
    pending.current = null;
    drag.current = null;
    document.body.classList.remove("resizing");
    setActive(false);
    onActiveChange?.(false);
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("diff.resizeColumn")}
      aria-valuenow={width}
      aria-valuemin={min}
      title={t("diff.resizeColumnHint")}
      tabIndex={0}
      onPointerDown={(e) => {
        e.preventDefault();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic events have no capturable pointer
        }
        const box = e.currentTarget.parentElement?.getBoundingClientRect();
        drag.current = { origin: (edge === "right" ? box?.left : box?.right) ?? 0 };
        document.body.classList.add("resizing");
        setActive(true);
        onActiveChange?.(true);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        // At most one layout per frame, however fast the pointer reports
        pending.current = edge === "right" ? e.clientX - d.origin : d.origin - e.clientX;
        if (frame.current !== null) return;
        frame.current = requestAnimationFrame(() => {
          frame.current = null;
          if (pending.current !== null) onChange(pending.current);
          pending.current = null;
        });
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => (onReset ? onReset() : onChange(COLUMN_DEFAULT))}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 8;
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          // Dragging the right edge to the right widens the column; the left edge widens it to the left
          const grow = (e.key === "ArrowRight") === (edge === "right");
          onChange(width + (grow ? step : -step));
        } else if (e.key === "Enter") {
          if (onReset) onReset();
          else onChange(COLUMN_DEFAULT);
        }
      }}
      className={cn("group absolute top-0 bottom-0 z-10 flex w-2 cursor-col-resize justify-center outline-none", edge === "right" ? "-right-1" : "-left-1")}
    >
      <span
        aria-hidden
        className={cn(
          "h-full w-0.5 bg-foreground/25 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100",
          active && "opacity-100",
        )}
      />
    </div>
  );
}

/** Actions at the bottom of the diff screen: commit, merge, discard */
function Actions({ id, title, status, busy, onDone }: { id: string; title: string; status: WtStatus; busy: boolean; onDone: () => Promise<void> }) {
  const t = useT();
  const [composing, setComposing] = useState(false);
  const [message, setMessage] = useState(title);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmPr, setConfirmPr] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const target = status.target ?? t("diff.originalBranch");
  const nothing = !status.dirty && status.commits === 0;

  const run = async (f: () => Promise<string>) => {
    setRunning(true);
    setError(null);
    setDone(null);
    try {
      setDone(await f());
      setComposing(false);
      setConfirmDiscard(false);
      setConfirmPr(false);
      await onDone();
    } catch (e) {
      setError(String(e));
    } finally {
      setRunning(false);
    }
  };
  const commit = () => run(async () => t("diff.committed", { hash: await api.commitSession(id, message) }));
  const merge = () =>
    run(async () => {
      const r = await api.mergeSession(id);
      if (r.cleaned) await useStore.getState().reloadSessions();
      return r.cleaned ? t("diff.mergedAndCleaned", { target: r.target }) : t("diff.merged", { target: r.target });
    });
  const pr = () => run(async () => t("diff.prCreated", { url: await api.createPr(id) }));
  const openEditor = async () => {
    setError(null);
    try {
      setDone(t("diff.openedIn", { editor: await api.openInEditor(id) }));
    } catch (e) {
      setError(String(e));
    }
  };
  const discard = () =>
    run(async () => {
      await api.discardSessionChanges(id);
      return t("diff.discarded");
    });

  const summary = !status.on_session_branch
    ? t("diff.branchChanged")
    : status.dirty
      ? t("diff.uncommitted")
      : status.merged
        ? t("diff.alreadyMerged", { target })
        : status.commits > 0
          ? t("diff.commitsNotMerged", { count: status.commits, target })
          : t("diff.noChanges");

  return (
    <div className="flex shrink-0 flex-col gap-2 border-t px-4 py-3">
      {composing ? (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void commit();
          }}
        >
          <GitCommitHorizontal className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <Input
            aria-label={t("diff.commitMessageLabel")}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            autoFocus
            className="h-8 grow text-sm"
          />
          <button type="button" onClick={() => setComposing(false)} className="h-8 rounded-lg px-3 text-muted-foreground hover:bg-accent hover:text-foreground">
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={running || !message.trim()}
            className="h-8 rounded-lg bg-primary px-3 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
          >
            {t("diff.commit")}
          </button>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void openEditor()} className="flex h-8 items-center gap-1.5 rounded-lg border border-input px-3 hover:bg-accent">
            <ExternalLink className="size-3.5" aria-hidden />
            {t("diff.openInEditor")}
          </button>
          {status.on_session_branch &&
            !status.dirty &&
            status.commits > 0 &&
            (confirmPr ? (
              <button
                type="button"
                disabled={running || busy}
                onClick={() => void pr()}
                className="flex h-8 items-center gap-1.5 rounded-lg border border-input px-3 hover:bg-accent disabled:opacity-40"
              >
                <GitPullRequest className="size-3.5" aria-hidden />
                {t("diff.pushAndCreatePr")}
              </button>
            ) : (
              <button
                type="button"
                disabled={running || busy}
                onClick={() => setConfirmPr(true)}
                className="flex h-8 items-center gap-1.5 rounded-lg border border-input px-3 hover:bg-accent disabled:opacity-40"
              >
                <GitPullRequest className="size-3.5" aria-hidden />
                {t("diff.createPr")}
              </button>
            ))}
          {/* Narrow: the status takes its own line above the buttons */}
          <span className="order-first basis-full text-xs text-muted-foreground @[44rem]:order-none @[44rem]:basis-auto @[44rem]:pl-2">
            {busy ? t("diff.busyDuringTurn") : summary}
          </span>
          <span className="grow" />
          {status.on_session_branch &&
            !nothing &&
            (confirmDiscard ? (
              <button
                type="button"
                disabled={running || busy}
                onClick={() => void discard()}
                className="flex h-8 items-center gap-1.5 rounded-lg px-3 text-error hover:bg-error/10 disabled:opacity-40"
              >
                <Trash2 className="size-3.5" aria-hidden />
                {t("diff.discardWithCommits")}
              </button>
            ) : (
              <button
                type="button"
                disabled={running || busy}
                onClick={() => setConfirmDiscard(true)}
                className="flex h-8 items-center gap-1.5 rounded-lg px-3 text-error hover:bg-error/10 disabled:opacity-40"
              >
                <Trash2 className="size-3.5" aria-hidden />
                {t("diff.discard")}
              </button>
            ))}
          {status.on_session_branch &&
            (status.dirty ? (
              <button
                type="button"
                disabled={running || busy}
                onClick={() => setComposing(true)}
                className="flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
              >
                <GitCommitHorizontal className="size-3.5" aria-hidden />
                {t("diff.commitEllipsis")}
              </button>
            ) : (
              status.commits > 0 &&
              !status.merged && (
                <button
                  type="button"
                  disabled={running || busy || !status.target}
                  title={status.target ? undefined : t("diff.noTargetBranch")}
                  onClick={() => void merge()}
                  className="flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
                >
                  <GitMerge className="size-3.5" aria-hidden />
                  {t("diff.mergeInto", { target })}
                </button>
              )
            ))}
        </div>
      )}
      {done && !error && <p className="text-xs text-muted-foreground select-text">{done}</p>}
      {error && <p className="text-xs whitespace-pre-wrap text-error">{error}</p>}
    </div>
  );
}

function sameDiff(a: Diff, b: Diff): boolean {
  if (a.patch !== b.patch || a.files.length !== b.files.length) return false;
  for (let i = 0; i < a.files.length; i++) {
    if (a.files[i].path !== b.files[i].path || a.files[i].added !== b.files[i].added || a.files[i].removed !== b.files[i].removed) {
      return false;
    }
  }
  return true;
}

const SPLIT_LINE_HEIGHT = 20;
const SPLIT_HUNK_HEIGHT = 28;
const SPLIT_VIRTUAL_THRESHOLD = 80;

function Split({ lines, scrollEl }: { lines: PatchLine[]; scrollEl: HTMLElement | null }) {
  const rows = useMemo(() => toSplit(lines), [lines]);
  const itemHeights = useMemo(
    () => (rows.length > SPLIT_VIRTUAL_THRESHOLD ? rows.map((r, i) => (r.kind === "hunk" && i > 0 ? SPLIT_HUNK_HEIGHT : SPLIT_LINE_HEIGHT)) : undefined),
    [rows],
  );
  const { start, end, topSpacer, bottomSpacer } = useVirtualRange({
    scrollEl,
    count: rows.length,
    itemHeight: SPLIT_LINE_HEIGHT,
    itemHeights,
    overscan: 25,
    threshold: SPLIT_VIRTUAL_THRESHOLD,
  });
  const visible = start === 0 && end === rows.length ? rows : rows.slice(start, end);
  const cell = (l: PatchLine | null, side: "old" | "new") => (
    <div className={cn("flex min-w-0 pr-3 pl-1", l ? ROW[l.kind] : "bg-card/40")}>
      <Num n={l ? l[side] : null} />
      <span className="min-w-0 overflow-hidden whitespace-pre">{l?.text ?? ""}</span>
    </div>
  );
  return (
    <div>
      {topSpacer > 0 && <div aria-hidden style={{ height: topSpacer }} />}
      {visible.map((r, offset) => {
        const i = start + offset;
        return r.kind === "hunk" ? (
          <div key={i} className={cn("flex pr-4 pl-1", ROW.hunk, i === 0 && "mt-0")}>
            <span className="w-12 shrink-0" />
            <span className="whitespace-pre">{r.left?.text}</span>
          </div>
        ) : (
          <div key={i} className="grid grid-cols-2 divide-x divide-border">
            {cell(r.left, "old")}
            {cell(r.right, "new")}
          </div>
        );
      })}
      {bottomSpacer > 0 && <div aria-hidden style={{ height: bottomSpacer }} />}
    </div>
  );
}
