import { ContextMenu, DropdownMenu } from "radix-ui";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Check,
  ChevronRight,
  CircleArrowUp,
  Eye,
  EyeOff,
  FolderPlus,
  GitBranch,
  ListFilter,
  ListTodo,
  Monitor,
  Pencil,
  Pin,
  Play,
  Settings2,
  Workflow,
  X,
  Plus,
} from "lucide-react";
import { Spinner, profileOf } from "./icons";
import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";

import { age, repoName } from "@/lib/format";
import { useT } from "@/i18n";
import { computerOf, plainOf } from "@/lib/computerMark";
import { renameDevice, useLinks, useLinkStanding } from "@/state/store/links";
import { cn } from "@/lib/utils";
import { shownTabs } from "@/state/sessionLayouts";
import {
  SIDEBAR_DEFAULT,
  SIDEBAR_MIN,
  useStore,
  openTabs,
  awaitsWorkflow,
  isAsking,
  isResting,
  isListedRecord,
  isDelegatedUnder,
  delegatedChildren,
  isBusyStatus,
} from "@/state/store";
import { agentName, ProviderLogo } from "./icons";
import type { KeptBranch, SessionRecord } from "@/lib/types";
import { Fold } from "./Fold";
import { SESSION_ROW, SessionLines } from "./SessionLines";
import { RenameField } from "./RenameField";
import { RowNameInput } from "./RowNameInput";
import { UltraRow } from "./UltraRow";
import { MENU_ITEM, pickByKey, SessionMenu, Shortcut } from "./SessionMenu";
import { SessionGitIcon } from "./SessionGitIcon";
import { focusAndSelect, PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import { startDrag } from "./pane/dnd";
import { ultraPaneOf, ultraTargetOf } from "@/state/paneIds";
import { standsForUltra, ultraRunsOf } from "@/state/store/ultraRuns";
import { openNewProject, startIn } from "@/state/newProject";
import { CHAT_GROUP, groupNameOf, groupsOf, hiddenBySuspendFilter, pinnedOf, PINNED_ZONE, stepGroup, withoutHidden, zoneOfGroup } from "@/state/sidebarOrder";
import { downloadPercent, downloadUpdate, showUpdatePrompt, useUpdate } from "@/state/update";

export function Sidebar() {
  const t = useT();
  const records = useStore((s) => s.records);
  const panes = useStore((s) => s.panes);
  const paneTabs = useStore((s) => s.paneTabs);
  const focusedTab = useStore((s) => s.panes[s.focusedPane]);
  const layout = useStore((s) => s.layout);
  const switchToSession = useStore((s) => s.switchToSession);
  const unread = useStore((s) => s.unread);

  // Compact: one line per session; profile and age move to the row's tooltip
  const compact = useStore((s) => s.settings.sidebar_density === "compact");
  // Where a branch of the tree meets its row: the middle of the row's first line
  const elbow = { "--elbow": compact ? "16px" : "18px" } as React.CSSProperties;
  const sidebarWidth = useStore((s) => s.sidebarWidth);
  const [closed, setClosed] = useFolded();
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
  const ultraRuns = useStore((s) => s.ultraRuns);
  const listed = useMemo(
    () =>
      Object.values(records)
        .filter((r) => isListedRecord(r) && !isDelegatedUnder(r, records))
        // Listed as its workflow, a session is placed by when that last started or ended too
        .map((r) => {
          if (!standsForUltra(ultraRuns, r.id)) return r;
          const last = Math.max(...ultraRunsOf(ultraRuns, r.id).map((u) => u.finished_at ?? u.created_at));
          return last > r.updated_at ? { ...r, updated_at: last } : r;
        }),
    [records, ultraRuns],
  );
  const viewTabs = useStore((s) => s.viewTabs);
  const open = useMemo(() => new Set(openTabs({ panes, paneTabs, layout })), [panes, paneTabs, layout]);
  // Sessions in a view put away count as open: their rows stay
  const inSight = useMemo(() => {
    const busyUltra = listed.flatMap((r) => (ultraRunsOf(ultraRuns, r.id).some((u) => u.status === "running" || u.status === "pending") ? [r.id] : []));
    return new Set([...[...open, ...viewTabs.flatMap((v) => (v.view ? shownTabs(v.view) : []))].map((id) => ultraTargetOf(id)?.sessionId ?? id), ...busyUltra]);
  }, [listed, ultraRuns, open, viewTabs]);
  const hidden = useMemo(() => (hideSuspended ? hiddenBySuspendFilter(listed, inSight) : null), [hideSuspended, listed, inSight]);
  const hiddenGroups = useStore((s) => s.settings.sidebar_hidden_groups) ?? NO_GROUPS;
  const hiddenKey = hidden ? [...hidden].join("\0") : "";
  const computers = useLinks((l) => l.computers);
  const { pinned, groups, linked } = useMemo(() => {
    const hiddenSet = hiddenKey ? new Set(hiddenKey.split("\0")) : null;
    const shown = hiddenSet ? listed.filter((r) => !hiddenSet.has(r.id)) : listed;
    // A session of a hidden project comes into sight while it is open, runs, or has something to tell
    const keep = new Set([...inSight, ...listed.filter((r) => isBusyStatus(r.status) || r.status === "stalled" || unread[r.id]).map((r) => r.id)]);
    const groupsOn = (pc: string | null) =>
      withoutHidden(
        groupsOf(
          shown.filter((r) => computerOf(r.id) === pc),
          sidebarSort,
          groupOrder,
        ),
        hiddenGroups,
        keep,
        pc ?? undefined,
      );
    return {
      pinned: pinnedOf(shown),
      groups: groupsOn(null),
      linked: computers
        .filter((c) => !c.pending)
        .map((c) => ({
          computer: c,
          groups: groupsOn(c.id),
        })),
    };
  }, [listed, hiddenKey, sidebarSort, groupOrder, computers, inSight, unread, hiddenGroups]);

  const repoLabelOf = (r: SessionRecord) => (r.chat ? undefined : repoNames[r.repo_path ?? ""] || repoName(r.repo_path || null));
  // An Ultra Workflow has a row of its own: in place of the session started for it, or below the one that asked for it
  const renderRow = (r: SessionRecord, showRepo?: boolean) => {
    const runs = ultraRunsOf(ultraRuns, r.id);
    const own = standsForUltra(ultraRuns, r.id);
    return (
      <Fragment key={r.id}>
        {!own && sessionRow(r, showRepo)}
        {runs.map((run, i) => {
          const tab = ultraPaneOf(r.id, run.id);
          const first = own && i === 0;
          return (
            <UltraRow
              key={run.id}
              run={run}
              record={r}
              first={first}
              age={age(run.finished_at ?? run.created_at)}
              compact={compact}
              renaming={renaming === run.id}
              setRenaming={setRenaming}
              focused={focusedTab === tab || (first && focusedTab === r.id)}
              open={open.has(tab) || (first && open.has(r.id))}
              repo={showRepo ? repoLabelOf(r) : undefined}
            />
          );
        })}
      </Fragment>
    );
  };
  const sessionRow = (r: SessionRecord, showRepo?: boolean) => (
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
      repoLabel={showRepo ? repoLabelOf(r) : undefined}
      renameSession={renameSession}
      switchToSession={switchToSession}
    />
  );
  const rowsIn = (items: SessionRecord[]) => items.reduce((n, r) => n + ultraRunsOf(ultraRuns, r.id).length + (standsForUltra(ultraRuns, r.id) ? 0 : 1), 0);
  // A linked computer has conversations of its own
  const groupLabel = (repo: string) => (repo.startsWith(CHAT_GROUP) ? chatGroupName || t("sidebar.conversations") : repoNames[repo] || repoName(repo || null));
  const renderGroup = ([repo, items]: [string, SessionRecord[]], among: string[], pc?: string) => {
    const key = groupNameOf(repo, pc);
    const isClosed = !!closed[key];
    const label = groupLabel(repo);
    const at = among.indexOf(key);
    const { saveSettings } = useStore.getState();
    const move = (by: -1 | 1) => () => void saveSettings({ sidebar_group_order: stepGroup(among, key, by, groupOrder) });
    return (
      <div key={key} data-group-key={key} data-reorder-zone={zoneOfGroup(key)}>
        <GroupHeader
          label={label}
          count={rowsIn(items)}
          closed={isClosed}
          path={repo === CHAT_GROUP ? null : plainOf(repo)}
          onToggle={() => setClosed((c) => ({ ...c, [key]: !c[key] }))}
          onRename={(name) =>
            repo === CHAT_GROUP ? useStore.getState().saveSettings({ chat_group_name: name.trim() }) : useStore.getState().renameRepoGroup(repo, name)
          }
          onPointerDown={(e) => startDrag(e, () => ({ kind: "group", key, title: label }))}
          onNewSession={() => startIn(repo, pc)}
          onUp={at > 0 ? move(-1) : undefined}
          onDown={at < among.length - 1 ? move(1) : undefined}
          hidden={hiddenGroups.includes(key)}
          onHide={() =>
            void saveSettings({ sidebar_hidden_groups: hiddenGroups.includes(key) ? hiddenGroups.filter((k) => k !== key) : [...hiddenGroups, key] })
          }
          onSettings={repo === CHAT_GROUP || !repo || pc ? undefined : () => useStore.getState().openRepos(repo)}
        />
        <Fold open={!isClosed} className="session-tree" style={elbow}>
          {items.map((r) => renderRow(r))}
        </Fold>
      </div>
    );
  };

  // Branches kept when their worktree was deleted, because they hold unmerged commits (shown until dismissed)
  const kept = useStore((s) => s.keptBranches);
  const { dismissKeptBranches } = useStore.getState();

  return (
    <nav data-sidebar aria-label={t("sidebar.label")} style={{ width: sidebarWidth }} className="relative flex shrink-0 flex-col border-r bg-sidebar">
      <SidebarResizer />
      <div className="flex h-9 shrink-0 items-center gap-1 pr-2 pl-4 text-xs text-muted-foreground">
        <span className="min-w-0 grow truncate">{t("sidebar.label")}</span>
        <button
          type="button"
          aria-label={t("draft.newProject")}
          title={t("draft.newProject")}
          onClick={() => openNewProject()}
          className="flex size-7 shrink-0 items-center justify-center rounded-lg hover:bg-accent hover:text-foreground"
        >
          <FolderPlus className="size-4" aria-hidden />
        </button>
        <ListOptions
          sort={sidebarSort}
          hideSuspended={hideSuspended}
          hiddenGroups={hiddenGroups.map((key) => ({ key, label: groupLabel(key), pc: computers.find((c) => c.id === groupComputer(key))?.name }))}
        />
      </div>

      <div data-sidebar-list className="flex min-h-0 grow flex-col overflow-y-auto px-2">
        {pinned.length > 0 && (
          <div data-reorder-zone={PINNED_ZONE}>
            <div data-reorder-head className={cn(GROUP_HEAD, !closed[PINNED_ZONE] && "tree-root")}>
              <button
                type="button"
                aria-expanded={!closed[PINNED_ZONE]}
                onClick={() => setClosed((c) => ({ ...c, [PINNED_ZONE]: !c[PINNED_ZONE] }))}
                className="flex h-full min-w-0 grow items-center gap-2 rounded-lg pl-2"
              >
                <span style={{ rotate: `${closed[PINNED_ZONE] ? 0 : 90}deg` }} className={CHEVRON}>
                  <ChevronRight className="size-3.5" aria-hidden />
                </span>
                <Pin className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 grow truncate text-left">{t("sidebar.pinned")}</span>
              </button>
              <span className="shrink-0 pr-2 pl-1 font-mono text-xs text-muted-foreground tabular">{rowsIn(pinned)}</span>
            </div>
            <Fold open={!closed[PINNED_ZONE]} className="session-tree" style={elbow}>
              {pinned.map((r) => renderRow(r, true))}
            </Fold>
          </div>
        )}
        <TaskQueue />
        {linked.length > 0 && (
          <ComputerHeader label={t("sidebar.thisComputer")} closed={!!closed[HERE]} onToggle={() => setClosed((c) => ({ ...c, [HERE]: !c[HERE] }))} />
        )}
        {groups.length === 0 && pinned.length === 0 && linked.length === 0 && <p className="px-2 py-4 text-xs text-muted-foreground">{t("sidebar.empty")}</p>}
        {!(linked.length > 0 && closed[HERE]) && groups.map((group) => renderGroup(group, namesOf(groups)))}
        {linked.map(({ computer, groups: theirs }) => (
          <div key={computer.id}>
            <ComputerHeader
              label={computer.name}
              pc={computer.id}
              closed={!!closed[computer.id]}
              onToggle={() => setClosed((c) => ({ ...c, [computer.id]: !c[computer.id] }))}
            />
            {!closed[computer.id] && theirs.map((group) => renderGroup(group, namesOf(theirs, computer.id), computer.id))}
          </div>
        ))}
        {hidden && hidden.size > 0 && <p className="px-2 py-2 text-xs text-muted-foreground">{t("sidebar.suspendedHidden", { count: hidden.size })}</p>}
      </div>

      {/* Notices only: gone when there is nothing to tell */}
      <div className="flex shrink-0 flex-col border-t p-2 empty:hidden">
        <UpdateRow />
        {kept.length > 0 && <KeptBranches items={kept} onDismiss={dismissKeptBranches} />}
      </div>
    </nav>
  );
}

/** A group's header is as large as a compact session. Its chevron is where the lines to its sessions start */
const GROUP_HEAD = "group/head relative mt-1 flex h-8 items-center rounded-lg hover:bg-accent";
const CHEVRON = "flex shrink-0 text-muted-foreground transition-[rotate] duration-150 motion-reduce:transition-none";

const NO_GROUPS: string[] = [];
const namesOf = (groups: [string, SessionRecord[]][], pc?: string) => groups.map(([key]) => groupNameOf(key, pc));
const groupComputer = (name: string) => (name.startsWith(CHAT_GROUP) ? name.slice(CHAT_GROUP.length) || null : computerOf(name));

const FOLDED_KEY = "plyfold.sidebarFolded";
/** The folded parts of the list, remembered across restarts */
function useFolded() {
  const [closed, setClosed] = useState<Record<string, boolean>>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]");
      return Array.isArray(saved) ? Object.fromEntries(saved.filter((k) => typeof k === "string").map((k) => [k, true])) : {};
    } catch {
      return {};
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(FOLDED_KEY, JSON.stringify(Object.keys(closed).filter((k) => closed[k])));
    } catch {
      // Folding still works, only not after a restart
    }
  }, [closed]);
  return [closed, setClosed] as const;
}

/** Key of this computer's own part of the list, once others are linked */
const HERE = "\0here";

/** The top level of the list when other computers are linked */
function ComputerHeader({ label, pc, closed, onToggle }: { label: string; pc?: string; closed: boolean; onToggle: () => void }) {
  const t = useT();
  const link = useLinkStanding(pc);
  const device = useLinks((l) => l.computers.find((c) => c.id === pc)?.device);
  const [renaming, setRenaming] = useState(false);
  const why = pc && link.at !== "connected" ? link.text : null;
  if (renaming && device)
    return (
      <div className="mt-2 pr-1 pl-1">
        <RenameField name={label} label={t("remote.deviceName")} onSave={(name) => renameDevice(device, name)} onClose={() => setRenaming(false)} />
      </div>
    );
  const header = (
    <div className="mt-2 flex items-center gap-0.5">
      <button
        type="button"
        aria-expanded={!closed}
        title={why ?? undefined}
        onClick={onToggle}
        className="flex h-7 min-w-0 grow items-center gap-1.5 rounded-md pr-2 pl-1 text-xs font-medium hover:bg-accent"
      >
        <span style={{ rotate: `${closed ? 0 : 90}deg` }} className="flex shrink-0 text-muted-foreground">
          <ChevronRight className="size-3.5" aria-hidden />
        </span>
        <Monitor className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 shrink truncate text-left">{label}</span>
        {why && <span className="ml-auto min-w-0 truncate font-normal text-muted-foreground">{why}</span>}
      </button>
      {!why && (
        <button
          type="button"
          aria-label={t("sidebar.newSessionOn", { name: label })}
          title={t("sidebar.newSessionOn", { name: label })}
          onClick={() => useStore.getState().newDraft(undefined, undefined, true, pc)}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Plus className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
  if (!device) return header;
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>{header}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        {/* The field takes the focus, not the header it replaces */}
        <ContextMenu.Content
          onKeyDown={pickByKey}
          className="z-[80] flex min-w-52 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground shadow-md"
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <ContextMenu.Item className={MENU_ITEM} onSelect={() => setRenaming(true)}>
            <Pencil className="size-3.5" aria-hidden />
            {t("sessionMenu.rename")}
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

const OPTION = cn(MENU_ITEM, "justify-between");

/** How the list is ordered, and whether suspended sessions are in it */
function ListOptions({
  sort,
  hideSuspended,
  hiddenGroups,
}: {
  sort: "recent" | "manual";
  hideSuspended: boolean;
  hiddenGroups: { key: string; label: string; pc?: string }[];
}) {
  const t = useT();
  const save = useStore.getState().saveSettings;
  const check = (
    <DropdownMenu.ItemIndicator>
      <Check className="size-3.5" aria-hidden />
    </DropdownMenu.ItemIndicator>
  );
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label={t("sidebar.listOptions")}
          title={t("sidebar.listOptions")}
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-lg hover:bg-accent hover:text-foreground data-[state=open]:bg-accent",
            // Something is out of sight
            (hideSuspended || hiddenGroups.length > 0) && "bg-accent text-foreground",
          )}
        >
          <ListFilter className="size-4" aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          className="z-[80] flex min-w-48 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground shadow-md"
        >
          <DropdownMenu.Label className="px-2 py-1 text-xs text-muted-foreground">{t("settings.sidebarSort")}</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={sort} onValueChange={(v) => void save({ sidebar_sort: v as "recent" | "manual" })}>
            <DropdownMenu.RadioItem value="recent" className={OPTION}>
              {t("settings.sidebarSortRecent")}
              {check}
            </DropdownMenu.RadioItem>
            <DropdownMenu.RadioItem value="manual" className={OPTION}>
              {t("settings.sidebarSortManual")}
              {check}
            </DropdownMenu.RadioItem>
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className="my-0.5 h-px bg-border" />
          <DropdownMenu.CheckboxItem checked={hideSuspended} onCheckedChange={(v) => void save({ sidebar_hide_suspended: v })} className={OPTION}>
            {t("sidebar.hideSuspended")}
            {check}
          </DropdownMenu.CheckboxItem>
          {hiddenGroups.length > 0 && (
            <>
              <DropdownMenu.Separator className="my-0.5 h-px bg-border" />
              <DropdownMenu.Label className="px-2 py-1 text-xs text-muted-foreground">{t("sidebar.hiddenProjects")}</DropdownMenu.Label>
              <div className="flex max-h-60 flex-col gap-0.5 overflow-y-auto">
                {hiddenGroups.map(({ key, label, pc }) => (
                  <DropdownMenu.Item
                    key={key}
                    title={key.startsWith(CHAT_GROUP) ? undefined : plainOf(key)}
                    onSelect={() => void save({ sidebar_hidden_groups: hiddenGroups.filter((g) => g.key !== key).map((g) => g.key) })}
                    className={cn(MENU_ITEM, "max-w-72 shrink-0")}
                  >
                    <span className="min-w-0 truncate">{label}</span>
                    {pc && <span className="min-w-0 truncate text-xs text-muted-foreground">{pc}</span>}
                    <span className="ml-auto flex shrink-0 items-center gap-1 pl-4 text-xs text-muted-foreground">
                      <Eye className="size-3.5" aria-hidden />
                      {t("sidebar.showProject")}
                    </span>
                  </DropdownMenu.Item>
                ))}
              </div>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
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
  const asking = useStore((s) => isAsking(s.pending[r.id]));
  const resting = useStore((s) => isResting(s.sessions[r.id]));
  const startingUltra = useStore((s) => !!s.sessions[r.id]?.startingUltra);
  // A workflow waiting to be allowed reads as a permission request
  const allowing = useStore((s) => awaitsWorkflow(s, r.id));
  const status = allowing ? "awaiting_permission" : r.status;
  const profile = profileOf(r);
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
          className={cn(SESSION_ROW, compact ? "mb-0.5 px-2 py-1.5" : "mb-1 p-2", focused ? "bg-accent" : open && "bg-accent/45")}
        >
          <SessionLines
            logo={
              startingUltra ? (
                <Workflow className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              ) : (
                <ProviderLogo agent={r.agent} className="text-muted-foreground" />
              )
            }
            title={
              renaming ? (
                <RowNameInput
                  label={t("sidebar.renameLabel")}
                  name={r.title}
                  onSave={(name) => void renameSession(r.id, name)}
                  onClose={() => setRenaming(null)}
                />
              ) : (
                <span className="min-w-0 grow truncate">{r.title}</span>
              )
            }
            marks={
              <>
                <SubagentBadge parentId={r.id} />
                <SessionGitIcon record={r} />
                {unread && (
                  <span
                    role="img"
                    aria-label={t("sidebar.unread")}
                    className={cn("size-1.5 shrink-0 rounded-full", unread === "error" ? "bg-error" : "bg-foreground")}
                  />
                )}
              </>
            }
            status={status}
            chat={r.chat}
            asking={asking}
            resting={resting}
            compact={compact}
            profile={profile}
            repo={repoLabel}
            age={updatedAge}
          />
        </a>
      </SessionMenu>
    </>
  );
});

const EMPTY_SUBAGENT_SUMMARY = { active: false, needsApproval: false };

/** On the parent's row while subagents work or wait for an answer. The list of them is in the side panel */
function SubagentBadge({ parentId }: { parentId: string }) {
  const t = useT();
  const delegated = useStore((s) => delegatedChildren(s.records, parentId));
  const children = useMemo(() => {
    let active = false;
    let needsApproval = false;
    for (const child of delegated) {
      if (child.status === "awaiting_permission") needsApproval = true;
      if (isBusyStatus(child.status)) active = true;
    }
    return { active, needsApproval };
  }, [delegated]);
  const selectSubagents = useMemo(() => {
    type Store = ReturnType<typeof useStore.getState>;
    let previousIds: string[] | undefined;
    let previousSubagents: Store["subagents"] | undefined;
    let summary = EMPTY_SUBAGENT_SUMMARY;
    return (s: Store) => {
      const ids = s.subagentsByParent[parentId];
      if (!ids?.length) {
        previousIds = undefined;
        previousSubagents = undefined;
        return EMPTY_SUBAGENT_SUMMARY;
      }
      if (ids === previousIds && s.subagents === previousSubagents) return summary;
      let active = false;
      let needsApproval = false;
      for (const paneId of ids) {
        const sub = s.subagents[paneId];
        if (!sub) continue;
        const approval = sub.permissions.length > 0 || sub.info.state === "requires_action";
        if (approval) needsApproval = true;
        if (approval || sub.info.state === "running" || sub.info.state === "waiting") active = true;
      }
      previousIds = ids;
      previousSubagents = s.subagents;
      if (active !== summary.active || needsApproval !== summary.needsApproval) summary = { active, needsApproval };
      return summary;
    };
  }, [parentId]);
  const subagents = useStore(selectSubagents);
  const needsApproval = children.needsApproval || subagents.needsApproval;
  if (!needsApproval && !children.active && !subagents.active) return null;
  const label = t(needsApproval ? "subagent.anyWaiting" : "subagent.anyRunning");
  return (
    <span role="img" aria-label={label} title={label} className={cn("flex shrink-0 items-center", needsApproval ? "text-permission" : "text-working")}>
      <Bot className="size-3" aria-hidden />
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
  onNewSession,
  onUp,
  onDown,
  hidden,
  onHide,
  onSettings,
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
  onNewSession: () => void;
  /** Absent at that end of the list */
  onUp?: () => void;
  onDown?: () => void;
  /** Whether the project is hidden, and only its sessions that need a look are here */
  hidden: boolean;
  onHide: () => void;
  onSettings?: () => void;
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
      <div className="mt-1 flex h-8 items-center pr-2 pl-7">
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
          className="h-6 min-w-0 grow rounded-sm bg-background px-1 outline outline-ring"
        />
      </div>
    );
  }
  const item = (key: string, icon: React.ReactNode, text: string, act: (() => void) | undefined) => (
    <ContextMenu.Item data-key={key} className={cn(MENU_ITEM, "[&>svg]:size-3.5 [&>svg]:text-muted-foreground")} disabled={!act} onSelect={act}>
      {icon}
      {text}
      <Shortcut k={key} />
    </ContextMenu.Item>
  );
  const separator = <ContextMenu.Separator className="my-0.5 h-px bg-border" />;
  return (
    <ContextMenu.Root>
      <ContextMenu.Portal>
        <ContextMenu.Content
          onKeyDown={pickByKey}
          className="z-[80] flex min-w-52 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground shadow-md"
          // The name field takes the focus, not the header it replaces
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {item("n", <Plus aria-hidden />, t("sidebar.newSessionHere"), onNewSession)}
          {separator}
          {item("r", <Pencil aria-hidden />, t("sessionMenu.rename"), () => setEditing(true))}
          {item("u", <ArrowUp aria-hidden />, t("sidebar.moveUp"), onUp)}
          {item("d", <ArrowDown aria-hidden />, t("sidebar.moveDown"), onDown)}
          {item("h", hidden ? <Eye aria-hidden /> : <EyeOff aria-hidden />, t(hidden ? "sidebar.showProject" : "sidebar.hideProject"), onHide)}
          {onSettings && (
            <>
              {separator}
              {item("s", <Settings2 aria-hidden />, t("sidebar.repoSettings"), onSettings)}
            </>
          )}
        </ContextMenu.Content>
      </ContextMenu.Portal>
      <ContextMenu.Trigger asChild>
        <div data-reorder-head onPointerDown={onPointerDown} className={cn(GROUP_HEAD, !closed && "tree-root")}>
          <button
            type="button"
            data-drag-ok
            aria-expanded={!closed}
            title={path ?? undefined}
            onClick={onToggle}
            onDoubleClick={() => setEditing(true)}
            className="flex h-full min-w-0 grow items-center gap-2 rounded-lg pl-2"
          >
            <span style={{ rotate: `${closed ? 0 : 90}deg` }} className={CHEVRON}>
              <ChevronRight className="size-3.5" aria-hidden />
            </span>
            <span className="min-w-0 grow truncate text-left">{label}</span>
          </button>
          <button
            type="button"
            aria-label={t("sidebar.renameGroup", { name: label })}
            title={t("sidebar.renameGroup", { name: label })}
            onClick={() => setEditing(true)}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 group-hover/head:opacity-100 hover:text-foreground focus-visible:opacity-100"
          >
            <Pencil className="size-3" aria-hidden />
          </button>
          {path && (
            <button
              type="button"
              aria-label={t("sidebar.groupSettings", { name: label })}
              title={t("sidebar.groupSettings", { name: label })}
              onClick={() => useStore.getState().openRepos(path)}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 group-hover/head:opacity-100 hover:text-foreground focus-visible:opacity-100"
            >
              <Settings2 className="size-3" aria-hidden />
            </button>
          )}
          <span className="shrink-0 pr-2 pl-1 font-mono text-xs text-muted-foreground tabular">{count}</span>
        </div>
      </ContextMenu.Trigger>
      {error && <p className="px-2 text-xs text-error">{error}</p>}
    </ContextMenu.Root>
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
