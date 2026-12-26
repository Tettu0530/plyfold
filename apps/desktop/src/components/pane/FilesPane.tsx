import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { GitFileState } from "@/lib/types";
import { fileNameOf } from "@/lib/urls";
import { cn } from "@/lib/utils";
import { filePathOf, filesSessionOf, useStore } from "@/state/store";
import { joinPath } from "@/state/recentFiles";
import { ColumnResizer, NARROW_PX, useColumnWidth, useWidth } from "./columnLayout";
import { FileExplorer } from "./FileExplorer";
import { PaneActions } from "./PaneActions";
import { FileView } from "./FileView";

/** The file opened from the explorer, with its change when it has one, and the line to show (a content search hit) */
interface Opened {
  rel: string;
  state: GitFileState | null;
  line?: number;
  /** Incremented on each opening, so the same line is brought into view again */
  seq: number;
}

/** Open what quick open (⌘P) asked the session's Files view to show */
function useFileTarget(sid: string, base: string | null, open: (rel: string, state: GitFileState | null, line?: number) => void) {
  const target = useStore((s) => s.fileTargets[sid]);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (!target || !base) return;
    let alive = true;
    // Its git state, so a changed file opens on its change as it does from the tree
    void api
      .fileStates(base)
      .then(
        (states) => states.find((x) => x.path === target.rel)?.state ?? null,
        () => null,
      )
      .then((state) => alive && openRef.current(target.rel, state, target.line));
    return () => {
      alive = false;
    };
  }, [target, base]);
}

/** A session's change marker for the explorer: tools ran, or the session's status moved */
function useSessionRefresh(sid: string): string {
  return useStore((s) => {
    const v = s.sessions[sid];
    return v ? `${v.historyLoaded ? 1 : 0}:${v.transcript.toolsVersion}:${v.record.status}` : "";
  });
}

function openedView(sessionId: string, base: string, opened: Opened, refreshVersion: string, onBack?: () => void) {
  const path = `${base.replace(/[\\/]+$/, "")}/${opened.rel}`;
  return (
    <FileView
      key={opened.rel}
      sessionId={sessionId}
      path={path}
      base={base}
      refreshVersion={refreshVersion}
      onBack={onBack}
      line={opened.line}
      navSeq={opened.seq}
      change={opened.state ? { root: base, rel: opened.rel, state: opened.state } : undefined}
    />
  );
}

/**
 * A session's working folder as a pane beside it: the file explorer in a resizable column, the opened file beside it.
 * Narrow: the explorer, then the file in its place.
 */
export function FilesPane({ index, id }: { index: number; id: string }) {
  const t = useT();
  const sid = filesSessionOf(id);
  const r = useStore((s) => s.records[sid]);
  const refreshVersion = useSessionRefresh(sid);
  const focused = useStore((s) => s.focusedPane === index);
  const { focusPane, closeTab } = useStore.getState();
  const pane = useRef<HTMLElement>(null);
  const width = useWidth(pane);
  const narrow = width < NARROW_PX;
  const [columnWidth, setColumnWidth] = useColumnWidth("plyfold.filesColumnWidth");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const sidebarId = useId();
  const [opened, setOpened] = useState<Opened | null>(null);
  const [reading, setReading] = useState(false);
  const base = r ? (r.worktree_path ?? r.repo_path) : null;
  const open = (rel: string, state: GitFileState | null, line?: number) => {
    setOpened((prev) => ({ rel, state, line, seq: (prev?.seq ?? 0) + 1 }));
    if (narrow) setReading(true);
  };
  useFileTarget(sid, base, (rel, state, line) => {
    open(rel, state, line);
    setSidebarOpen(true);
  });

  if (!r) {
    return (
      <section ref={pane} className="flex min-w-0 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
        <p>{t("diff.sessionGone")}</p>
        <button type="button" onClick={() => closeTab(index, id)} className="rounded-md px-2 py-1 hover:bg-accent hover:text-foreground">
          {t("pane.closePane")}
        </button>
      </section>
    );
  }
  const sidebarLabel = t(sidebarOpen ? "pane.hideFileList" : "pane.showFileList");
  const explorer = base ? (
    <FileExplorer
      base={base}
      refreshVersion={refreshVersion}
      selected={opened?.rel ?? null}
      onPick={(rel, state, line) => {
        open(rel, state, line);
        useStore.getState().noteRecentFile(joinPath(base, rel), sid);
      }}
    />
  ) : (
    <p className="p-4 text-xs text-muted-foreground">{t("pane.filesEmpty")}</p>
  );

  return (
    <section
      ref={pane}
      aria-label={t("pane.filesOf", { title: r.title })}
      onMouseDown={() => focusPane(index)}
      className={cn("@container flex min-w-0 flex-col", focused && "bg-foreground/[0.01]")}
    >
      <PaneActions slot={index} id={id}>
        {!narrow && (
          <button
            type="button"
            aria-label={sidebarLabel}
            title={sidebarLabel}
            aria-expanded={sidebarOpen}
            aria-controls={sidebarId}
            onClick={() => setSidebarOpen((open) => !open)}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {sidebarOpen ? <PanelLeftClose className="size-3.5" aria-hidden /> : <PanelLeftOpen className="size-3.5" aria-hidden />}
          </button>
        )}
      </PaneActions>

      {narrow ? (
        reading && opened && base ? (
          openedView(sid, base, opened, refreshVersion, () => setReading(false))
        ) : (
          explorer
        )
      ) : (
        <div className="flex min-h-0 grow">
          <div
            id={sidebarId}
            hidden={!sidebarOpen}
            className={cn("relative shrink-0", sidebarOpen && "flex")}
            style={{ width: Math.min(columnWidth, Math.round(width * 0.6)) }}
          >
            <aside aria-label={t("pane.files")} className="flex min-w-0 grow flex-col border-r">
              {explorer}
            </aside>
            <ColumnResizer width={columnWidth} onChange={setColumnWidth} />
          </div>
          <div className="flex min-w-0 grow flex-col">
            {opened && base ? openedView(sid, base, opened, refreshVersion) : <p className="p-4 text-xs text-muted-foreground">{t("pane.filesPick")}</p>}
          </div>
        </div>
      )}
    </section>
  );
}

/** The file explorer inside a session's side panel (explorer ⇔ file viewer) */
export function SessionFilesPanel({ sessionId }: { sessionId: string }) {
  const t = useT();
  const r = useStore((s) => s.records[sessionId]);
  const refreshVersion = useSessionRefresh(sessionId);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [reading, setReading] = useState(false);
  const base = r ? (r.worktree_path ?? r.repo_path) : null;
  const open = (rel: string, state: GitFileState | null, line?: number) => {
    setOpened((prev) => ({ rel, state, line, seq: (prev?.seq ?? 0) + 1 }));
    setReading(true);
  };
  useFileTarget(sessionId, base, open);

  if (!r) return null;
  if (!base) return <p className="p-4 text-xs text-muted-foreground">{t("pane.filesEmpty")}</p>;
  if (reading && opened) {
    return <div className="flex min-h-0 grow flex-col">{openedView(sessionId, base, opened, refreshVersion, () => setReading(false))}</div>;
  }
  return (
    <FileExplorer
      base={base}
      refreshVersion={refreshVersion}
      selected={opened?.rel ?? null}
      onPick={(rel, state, line) => {
        open(rel, state, line);
        useStore.getState().noteRecentFile(joinPath(base, rel), sessionId);
      }}
    />
  );
}

/** A single local file opened from a `file://` link, sharing the same viewer as the touched-files pane */
export function FilePane({ index, id }: { index: number; id: string }) {
  const t = useT();
  const page = useStore((s) => s.filePages[id]);
  const focused = useStore((s) => s.focusedPane === index);
  const refreshVersion = useStore((s) => {
    let tools = 0;
    let busy = 0;
    for (const sid in s.sessions) {
      const v = s.sessions[sid];
      tools += v.transcript.toolsVersion;
      if (v.record.status === "working") busy += 1;
    }
    return `${tools}:${busy}`;
  });
  const focusPane = useStore.getState().focusPane;
  const path = page?.path ?? filePathOf(id);
  return (
    <section
      aria-label={t("pane.fileLabel", { name: fileNameOf(path) })}
      onMouseDown={() => focusPane(index)}
      className={cn("@container flex min-w-0 flex-col", focused && "bg-foreground/[0.01]")}
    >
      <FileView path={path} base={null} line={page?.line} endLine={page?.endLine} navSeq={page?.navSeq ?? 0} refreshVersion={refreshVersion} />
    </section>
  );
}
