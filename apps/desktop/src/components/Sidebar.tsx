import {
  Bot,
  ChevronRight,
  CircleArrowUp,
  GitBranch,
  History,
  KeyRound,
  ListFilter,
  ListTodo,
  Pencil,
  Pin,
  Play,
  RotateCcw,
  Search,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import { Spinner } from "./icons";
import { memo, useId, useMemo, useRef, useState } from "react";

import { age, repoName } from "@/lib/format";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { shownTabs } from "@/state/sessionLayouts";
import {
  COMPARISON_HISTORY_PANE,
  SIDEBAR_DEFAULT,
  SIDEBAR_MIN,
  useStore,
  openTabs,
  awaitsWorkflow,
  isAsking,
  isResting,
  isListedRecord,
  isTrashedRecord,
  isDelegatedUnder,
  delegatedChildren,
  isBusyStatus,
} from "@/state/store";
import { agentName, ProviderLogo, STATUS, StatusIcon, statusLabelKey } from "./icons";
import type { KeptBranch, SessionRecord } from "@/lib/types";
import { useUnmerged } from "./useUnmerged";
import { Keys } from "./Keys";
import { SessionMenu } from "./SessionMenu";
import { SessionGitIcon } from "./SessionGitIcon";
import { focusAndSelect, PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import { startDrag } from "./pane/dnd";
import { CHAT_GROUP, groupsOf, hiddenBySuspendFilter, pinnedOf, PINNED_ZONE, zoneOfGroup } from "@/state/sidebarOrder";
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
  const switchToSession = useStore((s) => s.switchToSession);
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
  const hideSuspended = useStore((s) => !!s.settings.sidebar_hide_suspended);
  // A delegated session is shown under the session that started it (its badge and side panel), not as a row
  const listed = useMemo(() => Object.values(records).filter((r) => isListedRecord(r) && !isDelegatedUnder(r, records)), [records]);
  const viewTabs = useStore((s) => s.viewTabs);
  const open = new Set(openTabs({ panes, paneTabs, layout }));
  // Sessions in a view put away count as open: their rows stay
  const hidden = hideSuspended ? hiddenBySuspendFilter(listed, new Set([...open, ...viewTabs.flatMap((v) => (v.view ? shownTabs(v.view) : []))])) : null;
  const hiddenKey = hidden ? [...hidden].join("\0") : "";
  const { pinned, groups } = useMemo(() => {
    const shown = hiddenKey ? listed.filter((r) => !hiddenKey.split("\0").includes(r.id)) : listed;
    return {
      pinned: pinnedOf(shown),
      groups: groupsOf(shown, sidebarSort, groupOrder),
    };
  }, [listed, hiddenKey, sidebarSort, groupOrder]);

  const renderRow = (r: SessionRecord, showRepo?: boolean) => (
    <SessionRow
      key={r.id}
      record={r}
      updatedAge={age(r.updated_at)}
      compact={compact}
      renaming={renaming === r.id}
      setRenaming={setRenaming}
      focused={focusedTab === r.id}
      open={open.has(r.id)}
      unread={unread[r.id] ? (unread[r.id]?.error ? "error" : "turn") : null}
      repoLabel={showRepo && !r.chat ? repoNames[r.repo_path ?? ""] || repoName(r.repo_path || null) : undefined}
      renameSession={renameSession}
      switchToSession={switchToSession}
    />
  );
  const trashed = useMemo(
    () =>
      Object.values(records)
        .filter(isTrashedRecord)
        .sort((a, b) => (b.trashed_at ?? 0) - (a.trashed_at ?? 0)),
    [records],
  );
  // Branches kept when their worktree was deleted, because they hold unmerged commits (shown until dismissed)
  const kept = useStore((s) => s.keptBranches);
  const { noteKeptBranches: addKept, dismissKeptBranches } = useStore.getState();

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
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-pressed={open.has(COMPARISON_HISTORY_PANE)}
            onClick={() => void openInPane(COMPARISON_HISTORY_PANE, undefined, COMPARISON_HISTORY_PANE)}
            className={cn(
              "relative flex h-7 min-w-0 grow items-center gap-2 rounded-lg px-2 text-left text-muted-foreground hover:bg-accent hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground",
            )}
          >
            <History className="size-4" aria-hidden />
            {t("compare.history")}
          </button>
          <button
            type="button"
            aria-pressed={hideSuspended}
            aria-label={t("sidebar.hideSuspended")}
            title={t("sidebar.hideSuspended")}
            onClick={() => void useStore.getState().saveSettings({ sidebar_hide_suspended: !hideSuspended })}
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
          >
            <ListFilter className="size-4" aria-hidden />
          </button>
        </div>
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
            {!closed[PINNED_ZONE] && pinned.map((r) => renderRow(r, true))}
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
              {!isClosed && items.map((r) => renderRow(r))}
            </div>
          );
        })}
        {hidden && hidden.size > 0 && <p className="px-2 py-2 text-xs text-muted-foreground">{t("sidebar.suspendedHidden", { count: hidden.size })}</p>}
      </div>

      <div className="flex flex-col border-t p-2">
        <UpdateRow />
        {kept.length > 0 && <KeptBranches items={kept} onDismiss={dismissKeptBranches} />}
        {trashed.length > 0 && <TrashGroup items={trashed} onKept={addKept} />}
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
  updatedAge: string;
  compact: boolean;
  renaming: boolean;
  setRenaming: (id: string | null) => void;
  focused: boolean;
  open: boolean;
  unread: "error" | "turn" | null;
  repoLabel?: string;
  renameSession: (id: string, title: string) => Promise<void>;
  switchToSession: (id: string) => Promise<void>;
};

/**
 * One session. First line: agent, title, the Git state icon when it needs a look, unread dot and the state icon (with its word only while something is going on).
 * Second line: the profile (and the repository in the pinned section), and how long ago it was active.
 * Drag it onto a pane to open it there, or inside the sidebar to pin and place it
 */
const SessionRow = memo(function SessionRow({
  record: r,
  updatedAge,
  compact,
  renaming,
  setRenaming,
  focused,
  open,
  unread,
  repoLabel,
  renameSession,
  switchToSession,
}: RowProps) {
  const t = useT();
  const asking = useStore((s) => isAsking(s.sessions[r.id]));
  const resting = useStore((s) => isResting(s.sessions[r.id]));
  // A workflow waiting to be allowed reads as a permission request
  const allowing = useStore((s) => awaitsWorkflow(s, r.id));
  const status = allowing ? "awaiting_permission" : r.status;
  const st = resting && status === "working" ? { ...STATUS.working, color: "text-muted-foreground" } : STATUS[status];
  const quiet = status === "idle" || status === "suspended" || status === "closed" || status === "starting";
  const profile = r.profile === r.agent ? agentName(r.agent) : r.profile;
  return (
    <>
      <SessionMenu record={r} onRename={() => setRenaming(r.id)}>
        <a
          href="#"
          data-reorder-row={r.id}
          draggable={false}
          onPointerDown={(e) => {
            if (!renaming) startDrag(e, () => ({ kind: "session", id: r.id, title: r.title, agent: r.agent }));
          }}
          aria-current={focused ? "true" : undefined}
          title={compact ? t("sidebar.rowTitle", { title: r.title, profile, age: updatedAge }) : undefined}
          onClick={(e) => {
            e.preventDefault();
            void switchToSession(r.id);
          }}
          className={cn(
            "relative flex flex-col gap-1 rounded-lg text-foreground no-underline hover:bg-accent data-[state=open]:bg-accent",
            compact ? "mb-0.5 px-2 py-1.5" : "mb-1 p-2",
            focused ? "bg-accent" : open && "bg-accent/45",
          )}
        >
          <span className="flex min-w-0 items-center gap-2">
            <ProviderLogo agent={r.agent} className="text-muted-foreground" />
            {renaming ? (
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
            <SubagentBadge parentId={r.id} />
            <SessionGitIcon record={r} />
            {unread && (
              <span
                role="img"
                aria-label={t("sidebar.unread")}
                className={cn("size-1.5 shrink-0 rounded-full", unread === "error" ? "bg-error" : "bg-foreground")}
              />
            )}
            {/* Only the icon on the title line, so the title keeps its width; the word goes on the line below */}
            <span
              role="img"
              aria-label={t(statusLabelKey(status, r.chat, asking, resting))}
              title={t(statusLabelKey(status, r.chat, asking, resting))}
              className={cn("flex shrink-0 items-center", quiet ? "text-muted-foreground" : st.color)}
            >
              <StatusIcon status={status} chat={r.chat} asking={asking} resting={resting} className="size-3" />
            </span>
          </span>
          {!compact && (
            <span className="flex min-w-0 items-center gap-2 pl-[22px] text-xs text-muted-foreground">
              {/* The word only while something is going on: a quiet session adds nothing */}
              {!quiet && <span className={cn("shrink-0", st.color)}>{t(statusLabelKey(status, r.chat, asking, resting))}</span>}
              <span className="min-w-0 truncate">{profile}</span>
              {repoLabel && <span className="min-w-0 truncate">{repoLabel}</span>}
              <span className="ml-auto shrink-0 font-mono tabular">{updatedAge}</span>
            </span>
          )}
        </a>
      </SessionMenu>
    </>
  );
});

const EMPTY_SUBAGENT_SUMMARY = { count: 0, active: 0, needsApproval: false };

/**
 * A subagent count on the parent's row: the number still working (or waiting for an answer), or all of them once they
 * have finished. The list itself is in the pane's subagent button and in the side panel, so many subagents never grow
 * the sidebar
 */
function SubagentBadge({ parentId }: { parentId: string }) {
  const t = useT();
  const delegated = useStore((s) => delegatedChildren(s.records, parentId));
  const children = useMemo(() => {
    let active = 0;
    let needsApproval = false;
    for (const child of delegated) {
      if (child.status === "awaiting_permission") needsApproval = true;
      if (isBusyStatus(child.status)) active++;
    }
    return { count: delegated.length, active, needsApproval };
  }, [delegated]);
  const selectSubagents = useMemo(() => {
    type Store = ReturnType<typeof useStore.getState>;
    let previousIds: string[] | undefined;
    let previousSubagents: Store["subagents"] | undefined;
    let summary = { count: 0, active: 0, needsApproval: false };
    return (s: Store) => {
      const ids = s.subagentsByParent[parentId];
      if (!ids?.length) {
        previousIds = undefined;
        previousSubagents = undefined;
        return EMPTY_SUBAGENT_SUMMARY;
      }
      if (ids === previousIds && s.subagents === previousSubagents) return summary;
      let count = 0;
      let active = 0;
      let needsApproval = false;
      for (const paneId of ids) {
        const sub = s.subagents[paneId];
        if (!sub) continue;
        count++;
        const approval = sub.permissions.length > 0 || sub.info.state === "requires_action";
        if (approval) needsApproval = true;
        if (approval || sub.info.state === "running" || sub.info.state === "waiting") active++;
      }
      previousIds = ids;
      previousSubagents = s.subagents;
      if (count !== summary.count || active !== summary.active || needsApproval !== summary.needsApproval) {
        summary = { count, active, needsApproval };
      }
      return summary;
    };
  }, [parentId]);
  const subagents = useStore(selectSubagents);
  const summary = {
    count: children.count + subagents.count,
    active: children.active + subagents.active,
    needsApproval: children.needsApproval || subagents.needsApproval,
  };
  if (summary.count === 0) return null;
  const label = t("subagent.count", { count: summary.count });
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn(
        "flex shrink-0 items-center gap-0.5 font-mono text-xs tabular",
        summary.needsApproval ? "text-permission" : summary.active > 0 ? "text-working" : "text-muted-foreground",
      )}
    >
      <Bot className="size-3" aria-hidden />
      {summary.active > 0 ? summary.active : summary.count}
    </span>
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
function TrashGroup({ items, onKept }: { items: SessionRecord[]; onKept: (kept: KeptBranch[]) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { restoreSession, removeSession } = useStore.getState();
  const run = (p: Promise<KeptBranch | null | void>) => {
    setError(null);
    void p
      .then((kept) => {
        setConfirm(null);
        if (kept) onKept([kept]);
      })
      .catch((e) => setError(String(e)));
  };
  const anyWorktree = !!items.find((r) => r.id === confirm)?.worktree_path;
  const unmerged = useUnmerged(anyWorktree && confirm ? [confirm] : [])[0];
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
      {unmerged && <p className="px-2 pb-1 text-xs leading-relaxed text-muted-foreground">{t("sidebar.unmergedKept", { ...unmerged })}</p>}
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
          <EmptyTrashButton count={items.length} withWorktrees={items.filter((r) => !!r.worktree_path).map((r) => r.id)} onKept={onKept} />
          <p className="px-2 pt-0.5 text-xs leading-relaxed text-muted-foreground">{t("sidebar.trashNote")}</p>
          {error && <p className="px-2 text-xs whitespace-pre-wrap text-error">{error}</p>}
        </div>
      )}
    </div>
  );
}

/** Branches kept when their worktree was deleted, with how to delete them by hand */
function KeptBranches({ items, onDismiss }: { items: KeptBranch[]; onDismiss: () => void }) {
  const t = useT();
  return (
    <div role="status" className="flex items-start gap-2 rounded-lg px-2 py-1.5 text-xs leading-relaxed text-muted-foreground">
      <GitBranch className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <div className="flex min-w-0 grow flex-col gap-1">
        {items.map((b) => (
          <p key={b.branch} className="break-words">
            {t("sidebar.keptBranch", { ...b })}
          </p>
        ))}
      </div>
      <button
        type="button"
        aria-label={t("common.close")}
        title={t("common.close")}
        onClick={onDismiss}
        className="flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-foreground"
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}

function EmptyTrashButton({ count, withWorktrees, onKept }: { count: number; withWorktrees: string[]; onKept: (kept: KeptBranch[]) => void }) {
  const t = useT();
  const description = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const hasWorktrees = withWorktrees.length > 0;
  const unmerged = useUnmerged(open ? withWorktrees : []);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next) setError(null);
  };
  const empty = async (removeWorktrees: boolean) => {
    setBusy(true);
    setError(null);
    try {
      onKept(await useStore.getState().emptyTrash(removeWorktrees));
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
          {unmerged.length > 0 && <> {t("sidebar.unmergedKeptMany", { count: unmerged.length })}</>}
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
