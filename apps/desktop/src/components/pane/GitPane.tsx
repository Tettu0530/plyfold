import { ArrowLeft, MessageSquare } from "lucide-react";
import { useVisible } from "@/lib/visibility";
import { useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/lib/api";
import { diffAnchor, readDiffComments, type DiffAnchor, type DiffSide } from "@/lib/diffAnnotations";
import { parsePatch, toSplit, type FilePatch, type PatchLine } from "@/lib/patch";
import type { Diff, FileStat, GitHistory } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useVirtualRange } from "@/lib/virtual";
import { useT, type MessageKey } from "@/i18n";
import { diffSessionOf, isSessionDiff, useIsGitFolder, useStore } from "@/state/store";
import { Num, ROW, Unified, type RenderDiffNumber } from "../PatchLines";
import { Segmented } from "../Segmented";
import { ColumnResizer, NARROW_PX, useColumnWidth, useWidth } from "./columnLayout";
import { DiffComments } from "./DiffComments";
import { PaneActions } from "./PaneActions";

type View = "unified" | "split";

const BADGE: Record<FilePatch["status"], { letter: string; className: string; label: MessageKey }> = {
  added: { letter: "A", className: "text-working", label: "diff.badgeAdded" },
  deleted: { letter: "D", className: "text-error", label: "diff.badgeDeleted" },
  modified: { letter: "M", className: "text-muted-foreground", label: "diff.badgeModified" },
  renamed: { letter: "R", className: "text-muted-foreground", label: "diff.badgeRenamed" },
};

type FileRow = { stat: FileStat; patch: FilePatch | undefined };

export function DiffPane({ index, id }: { index: number; id: string }) {
  return <DiffPaneContent key={id} index={index} id={id} />;
}

function DiffPaneContent({ index, id }: { index: number; id: string }) {
  const t = useT();
  const sessionDiff = isSessionDiff(id);
  const sid = diffSessionOf(id);
  const record = useStore((s) => s.records[sid]);
  const inTurn = useStore((s) => !!s.sessions[sid]?.transcript.inTurn);
  const focused = useStore((s) => s.focusedPane === index);
  const { focusPane, closeTab } = useStore.getState();
  const diffVersion = useStore((s) => s.diffVersion);
  const pane = useRef<HTMLElement>(null);
  const width = useWidth(pane);
  const narrow = width < NARROW_PX;
  const [loaded, setLoaded] = useState<{ key: string; data: Diff | null; error: string | null; revision?: string; snapshotError?: string }>();
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [comments, setComments] = useState(() => (sessionDiff ? readDiffComments(sid) : []));
  const [selection, setSelection] = useState<{ anchor: DiffAnchor; origin: number } | null>(null);
  const [sel, setSel] = useState(0);
  // Narrow: whether a file's diff replaces the list
  const [reading, setReading] = useState(false);
  const [mode, setMode] = useState<View>("unified");
  const [tab, setTab] = useState<"changes" | "branch">("changes");
  const [branchInfo, setBranchInfo] = useState<{ base: string | null; branches: GitHistory["branches"] }>();
  const [branchError, setBranchError] = useState<string | null>(null);
  const [chosenTarget, setChosenTarget] = useState("");
  const status = record?.status;
  const busy = status === "working" || status === "awaiting_permission" || status === "starting" || status === "stalled";
  const [columnWidth, setColumnWidth] = useColumnWidth();
  const isGit = useIsGitFolder(record?.repo_path);
  const canRead = !!record?.repo_path && !record.chat && !record.side_of && isGit;
  const canReview = sessionDiff && !!record?.run_group && !record.trashed_at;
  const targets = branchInfo?.branches.map((b) => ({ ...b, ref: `refs/${b.remote ? "remotes" : "heads"}/${b.name}` })) ?? [];
  const target =
    targets.find((b) => b.ref === chosenTarget) ??
    targets.find((b) => b.name === branchInfo?.base) ??
    targets.find((b) => !b.remote && (b.name === "main" || b.name === "master"));
  const targetRef = target?.ref;
  const diffKey = `${tab}:${targetRef ?? ""}`;
  const data = loaded?.key === diffKey ? loaded.data : null;
  const revision = loaded?.key === diffKey ? loaded.revision : undefined;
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
  // Polling refreshes what is on screen: none while the tab is behind another or the window is hidden
  const visible = useVisible();
  useEffect(() => {
    if (!canRead || (tab === "branch" && !targetRef)) return;
    let alive = true;
    let request = 0;
    const reload = () => {
      const current = ++request;
      const generation = `${diffVersion}:${status ?? ""}`;
      const scope = tab === "branch" && targetRef ? ({ kind: "branch", target: targetRef } as const) : ({ kind: sessionDiff ? "session" : "working" } as const);
      const read = async () => {
        let snapshotError: string | undefined;
        if (canReview && commentsOpen) {
          try {
            const [revision, data] = await api.candidateDiffSnapshot(sid, generation);
            return { revision, data };
          } catch (problem) {
            snapshotError = String(problem);
          }
        }
        return { data: await api.sessionDiff(sid, scope, generation), snapshotError };
      };
      void read().then(
        (result) => {
          if (alive && request === current) {
            setLoaded((prev) =>
              prev &&
              prev.key === diffKey &&
              prev.error === null &&
              prev.data &&
              prev.revision === result.revision &&
              prev.snapshotError === result.snapshotError &&
              sameDiff(prev.data, result.data)
                ? prev
                : { key: diffKey, ...result, error: null },
            );
          }
        },
        (problem) => {
          if (alive && request === current) setLoaded({ key: diffKey, data: null, error: String(problem) });
        },
      );
    };
    reload();
    window.addEventListener("focus", reload);
    const timer = visible && (busy || (canReview && commentsOpen)) ? setInterval(reload, busy ? 5000 : 15000) : undefined;
    return () => {
      alive = false;
      window.removeEventListener("focus", reload);
      if (timer) clearInterval(timer);
    };
  }, [sid, status, busy, diffVersion, tab, targetRef, diffKey, sessionDiff, canRead, canReview, commentsOpen, visible]);

  const { files, total } = useMemo(() => {
    const byPath = new Map<string, FilePatch>();
    for (const patch of parsePatch(data?.patch ?? "")) {
      if (!byPath.has(patch.path)) byPath.set(patch.path, patch);
    }
    const total = { add: 0, del: 0 };
    // Counts come from the engine (--numstat); lines come from the patch
    const files: FileRow[] = (data?.files ?? []).map((stat) => {
      total.add += stat.added;
      total.del += stat.removed;
      return { stat, patch: byPath.get(stat.path) };
    });
    return { files, total };
  }, [data]);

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
  const patch = current?.patch;
  const commentedLines = new Set(
    comments.filter((comment) => comment.revision === revision && comment.path === patch?.path).map((comment) => `${comment.side}:${comment.start}`),
  );
  const renderNumber =
    commentsOpen && revision && patch
      ? (side: DiffSide, number: number) => {
          const anchor = selection?.anchor;
          const sameRange = anchor?.revision === revision && anchor.path === patch.path && anchor.side === side;
          const selected = sameRange && number >= anchor.start && number <= anchor.end;
          const commented = commentedLines.has(`${side}:${number}`);
          return (
            <button
              type="button"
              aria-label={t(side === "old" ? "diff.commentSelectOldLine" : "diff.commentSelectNewLine", { number })}
              aria-description={commented ? t("diff.commentOnLine") : undefined}
              aria-pressed={selected}
              className={cn(
                "relative w-10 shrink-0 pr-2 text-right select-none hover:bg-accent hover:text-foreground focus-visible:bg-accent",
                selected ? "bg-primary text-primary-foreground" : "text-muted-foreground",
              )}
              onClick={() => {
                const first = sameRange ? (selection?.origin ?? number) : number;
                const next = diffAnchor(patch.lines, revision, patch.path, side, number, first);
                setSelection({ origin: next.start === next.end ? number : first, anchor: next });
              }}
            >
              {number}
              {commented && <span className="absolute top-1/2 right-0.5 size-1 -translate-y-1/2 rounded-full bg-current" aria-hidden />}
            </button>
          );
        }
      : undefined;
  const emptyLabel =
    tab === "branch" && branchInfo && !target
      ? t(targets.length ? "diff.chooseComparisonBranch" : "diff.noComparisonBranches")
      : data && files.length === 0
        ? t(tab === "changes" && !sessionDiff ? "diff.noWorkingChanges" : "diff.noChanges")
        : null;
  const empty = emptyLabel ? <p className="p-4 text-xs text-muted-foreground">{emptyLabel}</p> : null;

  const list = (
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
  );

  return (
    <section
      ref={pane}
      aria-label={t("diff.diffPaneLabel", { title: r.title })}
      onMouseDown={() => focusPane(index)}
      className={cn("@container flex min-w-0 flex-col", focused && "bg-white/[0.01]")}
    >
      <PaneActions slot={index} id={id}>
        {data && total.add + total.del > 0 && (
          <span className="shrink-0 px-1 font-mono text-xs tabular">
            <span className="text-working">+{total.add}</span> <span className="text-error">−{total.del}</span>
          </span>
        )}
      </PaneActions>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5">
        {sessionDiff ? (
          <span className="text-xs text-muted-foreground">{t("diff.sessionChanges")}</span>
        ) : (
          <Segmented<"changes" | "branch">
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
        {canReview && (
          <button
            type="button"
            aria-expanded={commentsOpen}
            onClick={() => setCommentsOpen(!commentsOpen)}
            className={cn(
              "ml-auto inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs hover:bg-accent hover:text-foreground",
              commentsOpen ? "bg-accent text-foreground" : "text-muted-foreground",
            )}
          >
            <MessageSquare className="size-4" aria-hidden />
            {t("diff.comments")}
          </button>
        )}
      </div>

      {!sessionDiff && (tab === "changes" || target) && (
        <p className="shrink-0 truncate border-b px-4 py-2 text-xs text-muted-foreground" title={r.worktree_path ?? r.repo_path ?? undefined}>
          {tab === "branch" && target ? t("diff.branchRange", { base: target.name }) : tab === "changes" ? t("diff.workingRange") : null}
        </p>
      )}

      {narrow ? (
        // One column: the list, or the picked file's diff in its place
        reading && current ? (
          <FileDiff file={current} mode="unified" onBack={() => setReading(false)} renderNumber={renderNumber} />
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
            {current && <FileDiff file={current} mode={mode} onMode={setMode} renderNumber={renderNumber} />}
          </div>
        </div>
      )}

      {canReview && (
        <DiffComments
          id={sid}
          open={commentsOpen}
          comments={comments}
          setComments={setComments}
          revision={revision}
          snapshotError={loaded?.snapshotError ?? error}
          anchor={selection?.anchor ?? null}
          busy={busy || inTurn}
          onClearAnchor={() => setSelection(null)}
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
function FileDiff({
  file,
  mode,
  onMode,
  onBack,
  renderNumber,
}: {
  file: FileRow;
  mode: View;
  onMode?: (v: View) => void;
  onBack?: () => void;
  renderNumber?: RenderDiffNumber;
}) {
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
          <Unified lines={file.patch.lines} scrollEl={scrollEl} renderNumber={renderNumber} />
        ) : (
          <Split lines={file.patch.lines} scrollEl={scrollEl} renderNumber={renderNumber} />
        )}
      </div>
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

function Split({ lines, scrollEl, renderNumber }: { lines: PatchLine[]; scrollEl: HTMLElement | null; renderNumber?: RenderDiffNumber }) {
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
      {l?.[side] != null && renderNumber ? renderNumber(side, l[side]) : <Num n={l?.[side] ?? null} />}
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
