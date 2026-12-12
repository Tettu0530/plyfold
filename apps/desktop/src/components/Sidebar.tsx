import { Bot, ChevronRight, CircleArrowUp, History, KeyRound, ListTodo, Pencil, Pin, Play, RotateCcw, Search, Settings, Shield, Trash2, X } from "lucide-react";
import { Spinner } from "./icons";
import { useId, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { age, repoName } from "@/lib/format";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  COMPARISON_HISTORY_PANE,
  SIDEBAR_DEFAULT,
  SIDEBAR_MIN,
  useStore,
  openTabs,
  isAsking,
  isListedRecord,
  isTrashedRecord,
  panelModeOf,
} from "@/state/store";
import { agentName, ProviderLogo, STATUS, StatusIcon, statusLabelKey } from "./icons";
import type { SessionRecord } from "@/lib/types";
import { Keys } from "./Keys";
import { SessionMenu } from "./SessionMenu";
import { focusAndSelect, PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import { startDrag } from "./pane/dnd";
import { SubagentStateIcon } from "./pane/subagentStatus";
import { CHAT_GROUP, groupsOf, pinnedOf, PINNED_ZONE, zoneOfGroup } from "@/state/sidebarOrder";
import { keysOf } from "@/lib/keymap";
import { useBindings } from "@/state/keys";
import { downloadPercent, downloadUpdate, showUpdatePrompt, useUpdate } from "@/state/update";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

export function Sidebar() {
  const t = useT();
  const bindings = useBindings();
  const keys = { search: keysOf(bindings.search), settings: keysOf(bindings.settings) };
  const records = useStore((s) => s.records);
  const panes = useStore((s) => s.panes);
  const paneTabs = useStore((s) => s.paneTabs);
  const focusedTab = useStore((s) => s.panes[s.focusedPane]);
  const layout = useStore((s) => s.layout);
  const openInPane = useStore((s) => s.openInPane);
  const setSearchOpen = useStore((s) => s.setSearchOpen);
  const openSettings = useStore((s) => s.openSettings);
  const settingsOpen = useStore((s) => !!s.settingsView);
  const openProfiles = useStore((s) => s.openProfiles);
  const profilesOpen = useStore((s) => !!s.profilesView);
  const unread = useStore((s) => s.unread);

  // Compact: one line per session; profile and age move to the row's tooltip
  const compact = useStore((s) => s.settings.sidebar_density === "compact");
  const sidebarWidth = useStore((s) => s.sidebarWidth);
  const searchOpen = useStore((s) => s.searchOpen);
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  // Row being renamed
  const [renaming, setRenaming] = useState<string | null>(null);
  const repoNames = useStore((s) => s.repoNames);
  const chatGroupName = useStore((s) => s.settings.chat_group_name);
  const renameSession = useStore((s) => s.renameSession);

  // The pinned sessions on top; the rest grouped by repository (in the order the user placed the groups, else latest first)
  const sidebarSort = useStore((s) => s.settings.sidebar_sort ?? "recent");
  const groupOrder = useStore((s) => s.settings.sidebar_group_order);
  const { pinned, groups } = useMemo(() => {
    const listed = Object.values(records).filter(isListedRecord);
    return {
      pinned: pinnedOf(listed),
      groups: groupsOf(listed, sidebarSort, groupOrder),
    };
  }, [records, sidebarSort, groupOrder]);

  const open = new Set(openTabs({ panes, paneTabs, layout }));
  const rowProps = { compact, renaming, setRenaming, focusedTab, open, unread, repoNames, renameSession, openInPane };
  const trashed = useMemo(
    () =>
      Object.values(records)
        .filter(isTrashedRecord)
        .sort((a, b) => (b.trashed_at ?? 0) - (a.trashed_at ?? 0)),
    [records],
  );

  return (
    <nav data-sidebar aria-label={t("sidebar.label")} style={{ width: sidebarWidth }} className="relative flex shrink-0 flex-col border-r bg-sidebar">
      <SidebarResizer />
      <div className="flex flex-col p-2">
        <button
          type="button"
          onClick={() => setSearchOpen(true)}
          aria-haspopup="dialog"
          aria-expanded={searchOpen}
          // Anchor: pops up when pressed and stays in the selected color (not dimmed) while open, to show where it came from

          className={cn(
            "relative flex h-7 items-center gap-2 rounded-lg px-2 text-muted-foreground hover:bg-accent hover:text-foreground",

            searchOpen && "bg-accent text-foreground",
          )}
        >
          <Search className="size-4" aria-hidden />
          <span className="grow text-left">{t("sidebar.search")}</span>
          <Keys keys={keys.search} />
        </button>
        <button
          type="button"
          aria-pressed={open.has(COMPARISON_HISTORY_PANE)}
          onClick={() => void openInPane(COMPARISON_HISTORY_PANE, undefined, COMPARISON_HISTORY_PANE)}
          className={cn(
            "relative flex h-7 items-center gap-2 rounded-lg px-2 text-left text-muted-foreground hover:bg-accent hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground",
          )}
        >
          <History className="size-4" aria-hidden />
          {t("compare.history")}
        </button>
      </div>

      <div data-sidebar-list className="flex min-h-0 grow flex-col overflow-y-auto px-2">
        {pinned.length > 0 && (
          <div data-reorder-zone={PINNED_ZONE}>
            <div data-reorder-head className="group/head mt-1 flex h-7 items-center rounded-md text-xs text-muted-foreground hover:text-foreground">
              <button
                type="button"
                aria-expanded={!closed[PINNED_ZONE]}
                onClick={() => setClosed((c) => ({ ...c, [PINNED_ZONE]: !c[PINNED_ZONE] }))}
                className="flex h-7 min-w-0 grow items-center gap-1 rounded-md pl-1"
              >
                <span style={{ rotate: `${closed[PINNED_ZONE] ? 0 : 90}deg` }} className="flex shrink-0">
                  <ChevronRight className="size-3.5" aria-hidden />
                </span>
                <Pin className="size-3 shrink-0" aria-hidden />
                <span className="min-w-0 grow truncate text-left">{t("sidebar.pinned")}</span>
              </button>
              <span className="shrink-0 pr-2 pl-1 font-mono tabular">{pinned.length}</span>
            </div>
            {!closed[PINNED_ZONE] && pinned.map((r) => <SessionRow key={r.id} record={r} showRepo {...rowProps} />)}
          </div>
        )}
        <TaskQueue />
        {groups.length === 0 && pinned.length === 0 && <p className="px-2 py-4 text-xs text-muted-foreground">{t("sidebar.empty")}</p>}
        {groups.map(([repo, items]) => {
          const isClosed = !!closed[repo];
          const label = repo === CHAT_GROUP ? chatGroupName || t("sidebar.conversations") : repoNames[repo] || repoName(repo || null);
          return (
            <div key={repo} data-group-key={repo} data-reorder-zone={zoneOfGroup(repo)}>
              <GroupHeader
                label={label}
                count={items.length}
                closed={isClosed}
                path={repo === CHAT_GROUP ? null : repo}
                onToggle={() => setClosed((c) => ({ ...c, [repo]: !c[repo] }))}
                onRename={(name) =>
                  repo === CHAT_GROUP ? useStore.getState().saveSettings({ chat_group_name: name.trim() }) : useStore.getState().renameRepoGroup(repo, name)
                }
                onPointerDown={(e) => startDrag(e, () => ({ kind: "group", key: repo, title: label }))}
              />
              {!isClosed && items.map((r) => <SessionRow key={r.id} record={r} {...rowProps} />)}
            </div>
          );
        })}
      </div>

      <div className="flex flex-col border-t p-2">
        <UpdateRow />
        {trashed.length > 0 && <TrashGroup items={trashed} />}
        <button
          type="button"

          onClick={() => openProfiles()}
          className={cn(
            "relative flex h-7 items-center gap-2 rounded-lg px-2 text-muted-foreground hover:bg-accent hover:text-foreground",
            profilesOpen && "bg-accent text-foreground",
          )}
        >
          <KeyRound className="size-4" aria-hidden />
          <span className="grow text-left">{t("sidebar.profiles")}</span>
        </button>
        <button
          type="button"

          onClick={() => openSettings()}
          className={cn(
            "relative flex h-7 items-center gap-2 rounded-lg px-2 text-muted-foreground hover:bg-accent hover:text-foreground",
            settingsOpen && "bg-accent text-foreground",
          )}
        >
          <Settings className="size-4" aria-hidden />
          <span className="grow text-left">{t("sidebar.settings")}</span>
          <Keys keys={keys.settings} />
        </button>
      </div>
    </nav>
  );
}

type RowProps = {
  record: SessionRecord;
  /** Name the repository on the second line (in the pinned section, where sessions of several repositories mix) */
  showRepo?: boolean;
  compact: boolean;
  renaming: string | null;
  setRenaming: (id: string | null) => void;
  focusedTab: string | null | undefined;
  open: Set<string>;
  unread: Record<string, { error?: boolean } | undefined>;
  repoNames: Record<string, string>;
  renameSession: (id: string, title: string) => Promise<void>;
  openInPane: (id: string, slot?: number, key?: string) => Promise<void> | void;
};

/**
 * One session. First line: agent, title, unread dot and the state icon (with its word only while something is going on).
 * Second line: the profile (and the repository in the pinned section), and how long ago it was active.
 * Drag it onto a pane to open it there, or inside the sidebar to pin and place it
 */
function SessionRow({ record: r, showRepo, compact, renaming, setRenaming, focusedTab, open, unread, repoNames, renameSession, openInPane }: RowProps) {
  const t = useT();
  const asking = useStore((s) => isAsking(s.sessions[r.id]));
  const st = STATUS[r.status];
  const quiet = r.status === "idle" || r.status === "closed" || r.status === "starting";
  const profile = r.profile === r.agent ? agentName(r.agent) : r.profile;
  const repo = r.chat ? null : repoNames[r.repo_path ?? ""] || repoName(r.repo_path || null);
  return (
    <>
      <SessionMenu record={r} onRename={() => setRenaming(r.id)}>
        <a
          href="#"
          data-reorder-row={r.id}
          draggable={false}
          onPointerDown={(e) => {
            if (renaming !== r.id) startDrag(e, () => ({ kind: "session", id: r.id, title: r.title, agent: r.agent }));
          }}
          aria-current={focusedTab === r.id ? "true" : undefined}
          title={compact ? t("sidebar.rowTitle", { title: r.title, profile, age: age(r.updated_at) }) : undefined}
          onClick={(e) => {
            e.preventDefault();
            void openInPane(r.id, undefined, `session:${r.id}`);
          }}
          className={cn(
            "relative flex flex-col gap-1 rounded-lg text-foreground no-underline hover:bg-accent data-[state=open]:bg-accent",
            compact ? "mb-0.5 px-2 py-1.5" : "mb-1 p-2",
            focusedTab === r.id ? "bg-accent" : open.has(r.id) && "bg-accent/45",
          )}
        >
          <span className="flex min-w-0 items-center gap-2">
            <ProviderLogo agent={r.agent} className="text-muted-foreground" />
            {renaming === r.id ? (
              <input
                aria-label={t("sidebar.renameLabel")}
                defaultValue={r.title}
                ref={focusAndSelect}
                {...PLAIN_TEXT}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter" && !isImeKey(e)) {
                    const v = e.currentTarget.value;
                    setRenaming(null);
                    void renameSession(r.id, v);
                  } else if (e.key === "Escape") setRenaming(null);
                }}
                onBlur={(e) => {
                  const v = e.currentTarget.value;
                  setRenaming(null);
                  if (v.trim() && v !== r.title) void renameSession(r.id, v);
                }}
                className="min-w-0 grow rounded-sm bg-background px-1 outline outline-ring"
              />
            ) : (
              <span className="min-w-0 grow truncate">{r.title}</span>
            )}
            {unread[r.id] && (
              <span
                role="img"
                aria-label={t("sidebar.unread")}
                className={cn("size-1.5 shrink-0 rounded-full", unread[r.id]?.error ? "bg-error" : "bg-foreground")}
              />
            )}
            <span className={cn("flex shrink-0 items-center gap-1 text-xs", quiet ? "text-muted-foreground" : st.color)}>
              <StatusIcon status={r.status} chat={r.chat} asking={asking} className="size-3" />
              {/* The word only while something is going on; a quiet session shows just its icon (compact never shows it) */}
              {!compact && !quiet && t(statusLabelKey(r.status, r.chat, asking))}
            </span>
          </span>
          {!compact && (
            <span className="flex items-center gap-2 pl-[22px] text-xs text-muted-foreground">
              <span className="min-w-0 grow truncate">{showRepo && repo ? `${profile} · ${repo}` : profile}</span>
              <span className="font-mono tabular">{age(r.updated_at)}</span>
            </span>
          )}
        </a>
      </SessionMenu>
      <SubagentBranch parentId={r.id} focusedTab={focusedTab} open={open} />
    </>
  );
}

function SubagentSidebarRow({
  parentId,
  paneId,
  focusedTab,
  open,
}: {
  parentId: string;
  paneId: string;
  focusedTab: string | null | undefined;
  open: Set<string>;
}) {
  const t = useT();
  const info = useStore((s) => s.subagents[paneId]?.info);
  const hasPermission = useStore((s) => (s.subagents[paneId]?.permissions.length ?? 0) > 0);
  const inSidePanel = useStore((s) => {
    if (panelModeOf(s.settings) === "legacy") return false;
    const panel = s.sidePanels[parentId];
    return panel?.tab === "subagent" && panel.subagentId === info?.id;
  });
  if (!info) return null;
  const title = info.title || t("subagent.defaultTitle");
  const isFocused = focusedTab === paneId || (focusedTab === parentId && inSidePanel);
  const isOpen = open.has(paneId) || (open.has(parentId) && inSidePanel);
  return (
    <button
      type="button"
      aria-current={isFocused ? "true" : undefined}
      title={t("subagent.openPane", { title })}
      onClick={() => useStore.getState().openSubagent(parentId, info.id)}
      className={cn(
        "flex h-6 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground",
        isFocused ? "bg-accent text-foreground" : isOpen && "bg-accent/45 text-foreground",
      )}
    >
      <SubagentStateIcon state={info.state} stopReason={info.stop_reason} hasPermission={hasPermission} handedBack={info.handed_back} className="size-3" />
      <span className="min-w-0 grow truncate">{title}</span>
    </button>
  );
}

/** Compact collapsible subagent indicator under a parent session row; stays collapsed so many subagents never bloat the sidebar. */
function SubagentBranch({ parentId, focusedTab, open }: { parentId: string; focusedTab: string | null | undefined; open: Set<string> }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const ids = useStore((s) => s.subagentsByParent[parentId]);
  const summary = useStore(
    useShallow((s) => {
      const list = s.subagentsByParent[parentId] ?? [];
      let count = 0;
      let needsApproval = false;
      let running = false;
      for (const paneId of list) {
        const sub = s.subagents[paneId];
        if (!sub) continue;
        count++;
        if (sub.permissions.length > 0 || sub.info.state === "requires_action") needsApproval = true;
        else if (sub.info.state === "running" || sub.info.state === "waiting") running = true;
      }
      return { count, needsApproval, running };
    }),
  );
  if (!ids?.length || summary.count === 0) return null;

  return (
    <div className="mb-1 ml-4 border-l border-border pl-1.5">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={t("subagent.toggleList", { count: summary.count })}
        onClick={() => setExpanded((v) => !v)}
        className="flex h-6 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <ChevronRight className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-90")} aria-hidden />
        <Bot className="size-3 shrink-0" aria-hidden />
        <span className="min-w-0 grow truncate">{t("subagent.count", { count: summary.count })}</span>
        {summary.needsApproval ? (
          <Shield className="size-3 shrink-0 text-permission" aria-hidden />
        ) : summary.running ? (
          <Spinner className="size-3 shrink-0 text-working" aria-hidden />
        ) : null}
      </button>
      {expanded && (
        <div className="mt-0.5 flex max-h-48 flex-col gap-0.5 overflow-y-auto">
          {ids.map((paneId) => (
            <SubagentSidebarRow key={paneId} parentId={parentId} paneId={paneId} focusedTab={focusedTab} open={open} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The sidebar's right edge. Drag to resize (it follows the pointer), double-click or Enter for the default width,
 * arrow keys to nudge. Releasing well past the minimum width hides the sidebar (like Finder); it reopens at its last width
 */
function SidebarResizer() {
  const t = useT();
  const width = useStore((s) => s.sidebarWidth);
  const dragging = useRef<{ left: number; from: number; collapse: boolean } | null>(null);
  const [active, setActive] = useState(false);
  const frame = useRef<number | null>(null);
  const pending = useRef<number | null>(null);
  const end = () => {
    const d = dragging.current;
    dragging.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    if (pending.current !== null && d && !d.collapse) useStore.getState().setSidebarWidth(pending.current);
    pending.current = null;
    document.body.classList.remove("resizing");
    setActive(false);
    if (d?.collapse) {
      // Hide it, and reopen later at the width it had before this drag
      useStore.getState().setSidebarWidth(d.from);
      useStore.getState().toggleSidebar();
    }
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("sidebar.resize")}
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_MIN}
      title={t("sidebar.resizeHint")}
      tabIndex={0}
      onPointerDown={(e) => {
        // Don't start a text selection (it would select the panes' text while dragging)
        e.preventDefault();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic events have no capturable pointer
        }
        const nav = e.currentTarget.parentElement?.getBoundingClientRect();
        dragging.current = { left: nav?.left ?? 0, from: useStore.getState().sidebarWidth, collapse: false };
        document.body.classList.add("resizing");
        setActive(true);
      }}
      onPointerMove={(e) => {
        const d = dragging.current;
        if (!d) return;
        const w = e.clientX - d.left;
        d.collapse = w < SIDEBAR_MIN - 80;
        // At most one layout per frame, however fast the pointer reports
        pending.current = w;
        if (frame.current !== null) return;
        frame.current = requestAnimationFrame(() => {
          frame.current = null;
          if (pending.current !== null) useStore.getState().setSidebarWidth(pending.current);
          pending.current = null;
        });
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => useStore.getState().setSidebarWidth(SIDEBAR_DEFAULT)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 8;
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          useStore.getState().setSidebarWidth(width + (e.key === "ArrowLeft" ? -step : step));
        } else if (e.key === "Enter") useStore.getState().setSidebarWidth(SIDEBAR_DEFAULT);
      }}
      className="group absolute top-0 right-0 bottom-0 z-10 flex w-1.5 cursor-col-resize justify-end outline-none"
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

/** Download an available update or return to the restart prompt. */
function UpdateRow() {
  const t = useT();
  const state = useUpdate((s) => s.state);
  if (state.kind !== "available" && state.kind !== "downloading" && state.kind !== "downloaded") return null;
  const percent = state.kind === "downloading" ? downloadPercent(state.done, state.total) : null;
  const labelKey =
    state.kind === "downloading"
      ? "settings.updateDownloading"
      : state.kind === "downloaded"
        ? state.nextLaunch
          ? "settings.updateNextLaunchReady"
          : "settings.updateReady"
        : "sidebar.updateAvailable";
  return (
    <button
      type="button"
      disabled={state.kind === "downloading"}
      onClick={() => (state.kind === "downloaded" ? showUpdatePrompt(true) : void downloadUpdate())}
      className="flex h-7 items-center gap-2 rounded-lg px-2 text-foreground hover:bg-accent disabled:hover:bg-transparent"
    >
      {state.kind === "downloading" ? <Spinner className="size-4" /> : <CircleArrowUp className="size-4" aria-hidden />}
      <span className="grow truncate text-left">{t(labelKey, { version: state.version })}</span>
      {percent !== null && <span className="font-mono text-xs text-muted-foreground tabular">{percent}%</span>}
    </button>
  );
}

/**
 * Sessions moved to the trash, in the sidebar footer (closed until opened). Each can be restored as it was or
 * deleted for good; deleting asks whether its worktree and branch go too. Records left for 30 days are deleted at the
 * next start, without their worktrees
 */
function TrashGroup({ items }: { items: SessionRecord[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { restoreSession, removeSession } = useStore.getState();
  const run = (p: Promise<void>) => {
    setError(null);
    void p.then(() => setConfirm(null)).catch((e) => setError(String(e)));
  };
  const anyWorktree = !!items.find((r) => r.id === confirm)?.worktree_path;
  const choices = confirm && (
    <div className="flex flex-col gap-0.5 nested-surface-1 border">
      {anyWorktree && (
        <button
          type="button"
          onClick={() => run(removeSession(confirm, true))}
          className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-xs text-error hover:bg-error/10"
        >
          <Trash2 className="size-3.5" aria-hidden />
          {t("sessionMenu.deleteWithWorktree")}
        </button>
      )}
      <button
        type="button"
        onClick={() => run(removeSession(confirm, false))}
        className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-xs text-error hover:bg-error/10"
      >
        <Trash2 className="size-3.5" aria-hidden />
        {anyWorktree ? t("sessionMenu.deleteRecordOnly") : t("sessionMenu.deleteRecord")}
      </button>
      <button type="button" onClick={() => setConfirm(null)} className="flex h-7 items-center rounded-md px-2 text-left text-xs hover:bg-accent">
        {t("sessionMenu.cancel")}
      </button>
    </div>
  );
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex h-7 w-full items-center gap-2 rounded-lg px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <Trash2 className="size-4" aria-hidden />
        <span className="grow text-left">{t("sidebar.trash")}</span>
        <span className="font-mono text-xs tabular">{items.length}</span>
        <span style={{ rotate: `${open ? 90 : 0}deg` }} className="flex">
          <ChevronRight className="size-3.5" aria-hidden />
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-0.5 pb-2">
          <div className="max-h-[min(35dvh,20rem)] overflow-y-auto overscroll-contain">
            {items.map((r) => (
              <div key={r.id} className="flex flex-col gap-1">
                <div className="group flex h-8 items-center gap-2 rounded-lg pr-1 pl-2 hover:bg-accent">
                  <ProviderLogo agent={r.agent} className="text-muted-foreground" />
                  <span className="min-w-0 grow truncate text-muted-foreground" title={r.title}>
                    {r.title}
                  </span>
                  <button
                    type="button"
                    aria-label={t("sidebar.restore", { title: r.title })}
                    title={t("sidebar.restore", { title: r.title })}
                    onClick={() => run(restoreSession(r.id))}
                    className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-background hover:text-foreground focus-visible:opacity-100"
                  >
                    <RotateCcw className="size-3.5" aria-hidden />
                  </button>
                  <button
                    type="button"
                    aria-label={t("sidebar.deleteForGood", { title: r.title })}
                    title={t("sidebar.deleteForGood", { title: r.title })}
                    onClick={() => setConfirm(r.id)}
                    className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-background hover:text-error focus-visible:opacity-100"
                  >
                    <Trash2 className="size-3.5" aria-hidden />
                  </button>
                </div>
                {confirm === r.id && choices}
              </div>
            ))}
          </div>
          <EmptyTrashButton count={items.length} hasWorktrees={items.some((r) => !!r.worktree_path)} />
          <p className="px-2 pt-0.5 text-xs leading-relaxed text-muted-foreground">{t("sidebar.trashNote")}</p>
          {error && <p className="px-2 text-xs whitespace-pre-wrap text-error">{error}</p>}
        </div>
      )}
    </div>
  );
}

function EmptyTrashButton({ count, hasWorktrees }: { count: number; hasWorktrees: boolean }) {
  const t = useT();
  const description = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next) setError(null);
  };
  const empty = async (removeWorktrees: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await useStore.getState().emptyTrash(removeWorktrees);
      changeOpen(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={(next) => !busy && changeOpen(next)}>
      <PopoverTrigger asChild>
        <button
          type="button"

          className={cn(
            "relative flex h-7 items-center gap-2 rounded-lg px-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-error data-[state=open]:bg-accent",
          )}
        >
          {t("sidebar.emptyTrash")}
        </button>
      </PopoverTrigger>
      <PopoverContent
        inset="compact"
        side="right"
        align="end"
        sideOffset={8}
        aria-label={t("sidebar.emptyTrash")}
        aria-describedby={description}
        aria-busy={busy}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancel.current?.focus();
        }}
        className="z-[58] flex w-64 flex-col gap-0.5 text-xs"
      >
        <p id={description} className="px-2 py-1.5 text-muted-foreground">
          {t("sidebar.emptyTrashConfirm", { count })}
        </p>
        {(hasWorktrees ? [false, true] : [false]).map((removeWorktrees) => (
          <button
            key={String(removeWorktrees)}
            type="button"
            disabled={busy}
            onClick={() => void empty(removeWorktrees)}
            className="flex min-h-7 items-center gap-2 rounded-md px-2 py-1 text-left text-error hover:bg-error/10 disabled:opacity-50"
          >
            <Trash2 className="size-3.5 shrink-0" aria-hidden />
            {t(removeWorktrees ? "sidebar.emptyTrashWithWorktrees" : hasWorktrees ? "sidebar.emptyTrashKeepWorktrees" : "sidebar.emptyTrash")}
          </button>
        ))}
        {error && (
          <p role="alert" className="px-2 py-1 whitespace-pre-wrap text-error">
            {error}
          </p>
        )}
        <button
          ref={cancel}
          type="button"
          disabled={busy}
          onClick={() => changeOpen(false)}
          className="flex h-7 items-center rounded-md px-2 text-left hover:bg-accent disabled:opacity-50"
        >
          {t("sessionMenu.cancel")}
        </button>
      </PopoverContent>
    </Popover>
  );
}

/**
 * A group's header: opens and closes the group. Double-click it, or the pencil that shows on hover, to rename the
 * group in place (Enter keeps, Esc cancels, an empty name goes back to the default)
 */
function GroupHeader({
  label,
  count,
  closed,
  path,
  onToggle,
  onRename,
  onPointerDown,
}: {
  label: string;
  count: number;
  closed: boolean;
  /** The repository's path (shown as the tooltip); null for conversations */
  path: string | null;
  onToggle: () => void;
  onRename: (name: string) => Promise<void>;
  /** Press on the header: the sidebar starts dragging the group from here */
  onPointerDown?: (e: React.PointerEvent) => void;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const done = (name: string | null) => {
    setEditing(false);
    if (name === null || name.trim() === label) return;
    setError(null);
    void onRename(name).catch((e) => setError(String(e)));
  };
  if (editing) {
    return (
      <div className="mt-1 flex h-7 items-center pr-2 pl-1">
        <input
          aria-label={t("sidebar.groupName")}
          defaultValue={label}
          ref={focusAndSelect}
          {...PLAIN_TEXT}
          maxLength={80}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter" && !isImeKey(e)) done(e.currentTarget.value);
            else if (e.key === "Escape") done(null);
          }}
          onBlur={(e) => done(e.currentTarget.value)}
          className="h-6 min-w-0 grow rounded-sm bg-background px-1 text-xs outline outline-ring"
        />
      </div>
    );
  }
  return (
    <>
      <div
        data-reorder-head
        onPointerDown={onPointerDown}
        className="group/head mt-1 flex h-7 items-center rounded-md text-xs text-muted-foreground hover:text-foreground"
      >
        <button
          type="button"
          data-drag-ok
          aria-expanded={!closed}
          title={path ?? undefined}
          onClick={onToggle}
          onDoubleClick={() => setEditing(true)}
          className="flex h-7 min-w-0 grow items-center gap-1 rounded-md pl-1"
        >
          <span style={{ rotate: `${closed ? 0 : 90}deg` }} className="flex shrink-0">
            <ChevronRight className="size-3.5" aria-hidden />
          </span>
          <span className="min-w-0 grow truncate text-left">{label}</span>
        </button>
        <button
          type="button"
          aria-label={t("sidebar.renameGroup", { name: label })}
          title={t("sidebar.renameGroup", { name: label })}
          onClick={() => setEditing(true)}
          className="flex size-6 shrink-0 items-center justify-center rounded-md opacity-0 group-hover/head:opacity-100 hover:bg-accent focus-visible:opacity-100"
        >
          <Pencil className="size-3" aria-hidden />
        </button>
        <span className="shrink-0 pr-2 pl-1 font-mono tabular">{count}</span>
      </div>
      {error && <p className="px-2 text-xs text-error">{error}</p>}
    </>
  );
}

/** Prompts waiting to start as sessions, first first (shown only while there are any) */
function TaskQueue() {
  const t = useT();
  const tasks = useStore((s) => s.tasks);
  const limit = useStore((s) => s.settings.max_parallel ?? 2);
  const profiles = useStore((s) => s.profiles);
  const [open, setOpen] = useState(true);
  if (tasks.length === 0) return null;
  const { cancelTask, startTaskNow } = useStore.getState();
  return (
    <div className="mb-1">
      <button
        type="button"
        aria-expanded={open}
        title={t("sidebar.queueHint", { count: limit })}
        onClick={() => setOpen((o) => !o)}
        className="mt-1 flex h-7 w-full items-center gap-1 rounded-md pr-2 pl-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <span style={{ rotate: `${open ? 90 : 0}deg` }} className="flex">
          <ChevronRight className="size-3.5" aria-hidden />
        </span>
        <ListTodo className="size-3.5" aria-hidden />
        <span className="grow text-left">{t("sidebar.queue")}</span>
        <span className="font-mono tabular">{tasks.length}</span>
      </button>
      {open &&
        tasks.map((task) => {
          const agent = profiles.find((p) => p.name === task.profile)?.agent ?? task.profile;
          return (
            <div key={task.id} className="group flex flex-col gap-0.5 rounded-lg px-2 py-1.5 hover:bg-accent">
              <span className="flex min-w-0 items-center gap-2">
                <ProviderLogo agent={agent} className="text-muted-foreground" />
                <span className="min-w-0 grow truncate" title={task.prompt}>
                  {task.title}
                </span>
              </span>
              <span className="flex min-w-0 items-center gap-2 pl-[22px] text-xs text-muted-foreground">
                <span className="shrink-0">{task.profile === agent ? agentName(agent) : task.profile}</span>
                <span className="min-w-0 grow truncate">{repoName(task.repo)}</span>
                <button
                  type="button"
                  aria-label={t("sidebar.startNow", { title: task.title })}
                  title={t("sidebar.startNow", { title: task.title })}
                  onClick={() => void startTaskNow(task.id)}
                  className="flex size-5 shrink-0 items-center justify-center rounded-md opacity-0 group-hover:opacity-100 hover:bg-background hover:text-foreground focus-visible:opacity-100"
                >
                  <Play className="size-3" aria-hidden />
                </button>
                <button
                  type="button"
                  aria-label={t("sidebar.cancelTask", { title: task.title })}
                  title={t("sidebar.cancelTask", { title: task.title })}
                  onClick={() => void cancelTask(task.id)}
                  className="flex size-5 shrink-0 items-center justify-center rounded-md opacity-0 group-hover:opacity-100 hover:bg-background hover:text-error focus-visible:opacity-100"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </span>
              {task.error && <span className="pl-[22px] text-xs whitespace-pre-wrap text-error">{t("sidebar.taskFailed", { error: task.error })}</span>}
            </div>
          );
        })}
    </div>
  );
}
