// The views open, as tabs in the title bar. Each is a whole pane layout, named after the sessions in it (or by the
// user). They look unlike the tabs inside a pane: rounded, with a split mark when the view has several panes
import { ChevronDown, Columns2, ListX, Pencil, Plus, X } from "lucide-react";
import { ContextMenu, DropdownMenu } from "radix-ui";
import { memo, useEffect, useMemo, useRef, useState } from "react";

import { useT } from "@/i18n";
import { focusAndSelect, PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import type { SessionRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { awaitsWorkflow, isArtifact, isAsking, isCompare, isDraft, isFiles, isGit, isResting, isTerminal, useStore, type State } from "@/state/store";
import { atHome } from "@/state/store/settings";
import { leaves } from "@/state/layout";
import { ultraTargetOf } from "@/state/paneIds";
import { frontSessions, viewNames, type ViewTab } from "@/state/viewTabs";
import { startDrag } from "./pane/dnd";
import { MenuDivider, SplitItems } from "./pane/PaneMenu";
import { MENU_ITEM, pickByKey } from "./SessionMenu";
import { ProviderLogo, StatusIcon } from "./icons";

/** Sessions named on a tab before the rest are counted */
const NAMED = 2;

type Mark = { status: SessionRecord["status"]; chat: boolean; asking: boolean; resting: boolean } | null;

/** The state worth showing: the session that needs the user most, then one that runs. Idle ones show nothing */
function markOf(s: State, ids: readonly string[]): Mark {
  const ultraOf = (id: string) => s.workflows[ultraTargetOf(id)?.workflowId ?? ""];
  const urgency = (id: string) => {
    const ultra = ultraOf(id);
    if (ultra) return ultra.status === "pending" || (ultra.status === "running" && ultra.question) ? 5 : ultra.status === "running" ? 2 : 0;
    const status = s.records[id]?.status;
    if (status === "awaiting_permission" || awaitsWorkflow(s, id) || isAsking(s.pending[id])) return 5;
    if (status === "error") return 4;
    if (status === "stalled") return 3;
    if (status === "working" || status === "starting") return 2;
    return 0;
  };
  const top = ids.reduce<string | null>((a, b) => (urgency(b) > (a ? urgency(a) : 0) ? b : a), null);
  if (!top) return null;
  if (ultraOf(top)) return { status: urgency(top) === 5 ? "awaiting_permission" : "working", chat: false, asking: false, resting: false };
  const r = s.records[top];
  const status = urgency(top) === 5 ? "awaiting_permission" : r.status;
  return { status, chat: !!r.chat, asking: isAsking(s.pending[top]), resting: isResting(s.sessions[top]) };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function sameMark(a: Mark, b: Mark): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.status === b.status && a.chat === b.chat && a.asking === b.asking && a.resting === b.resting;
}

interface ViewShapeSummary {
  ids: string[];
  front: number;
  split: boolean;
}

function summarizeShape(shape: Pick<State, "layout" | "panes" | "paneTabs" | "focusedPane">): ViewShapeSummary {
  return {
    ids: viewNames(shape),
    front: frontSessions(shape).length,
    split: leaves(shape.layout).length > 1,
  };
}

function useView(tab: ViewTab) {
  const t = useT();
  const staticShape = useMemo(() => (tab.view ? summarizeShape(tab.view) : null), [tab.view]);
  // For put-away views, layout/panes/paneTabs are frozen in `tab.view`; skip reading store slices on every stream flush.
  const selectShape = useMemo(() => {
    if (staticShape) return () => staticShape;
    let prevLayout: State["layout"] | undefined;
    let prevPanes: State["panes"] | undefined;
    let prevPaneTabs: State["paneTabs"] | undefined;
    let prev: ViewShapeSummary = { ids: [], front: 0, split: false };
    return (s: State): ViewShapeSummary => {
      if (s.layout === prevLayout && s.panes === prevPanes && s.paneTabs === prevPaneTabs) return prev;
      prevLayout = s.layout;
      prevPanes = s.panes;
      prevPaneTabs = s.paneTabs;
      const next = summarizeShape(s);
      if (next.front === prev.front && next.split === prev.split && sameStringArray(next.ids, prev.ids)) return prev;
      prev = next;
      return next;
    };
  }, [staticShape]);
  const { ids, front, split } = useStore(selectShape);
  const selectMeta = useMemo(() => {
    let prevRecords: State["records"] | undefined;
    let prevWorkflows: State["workflows"] | undefined;
    let prev: { titles: string[]; agents: string[] } = { titles: [], agents: [] };
    return (s: State) => {
      if (s.records === prevRecords && s.workflows === prevWorkflows) return prev;
      prevRecords = s.records;
      prevWorkflows = s.workflows;
      const titles = ids.map((id) => {
        const record = s.records[id];
        if (record) return record.title;
        if (isDraft(id)) return t("draft.title");
        if (isCompare(id)) return t("compare.title");
        const ultra = ultraTargetOf(id);
        if (ultra) return (s.workflows[ultra.workflowId] ?? s.ultraRuns[ultra.workflowId])?.title ?? t("subagent.ultraTitle");
        if (isGit(id)) return t("pane.git");
        if (isFiles(id)) return t("pane.files");
        if (isTerminal(id)) return t("pane.terminal");
        if (isArtifact(id)) return t("pane.artifact");
        return t("pane.previewNew");
      });
      const agents = [...new Set(ids.flatMap((id) => s.records[id]?.agent ?? []))];
      if (sameStringArray(titles, prev.titles) && sameStringArray(agents, prev.agents)) return prev;
      prev = { titles, agents };
      return prev;
    };
  }, [ids, t]);
  const { titles, agents } = useStore(selectMeta);
  const selectMark = useMemo(() => {
    let prevRecords: State["records"] | undefined;
    let prevPending: State["pending"] | undefined;
    let prevWorkflows: State["workflows"] | undefined;
    let prevWfBySession: State["workflowsBySession"] | undefined;
    let prevHasWorking = false;
    let prevMark: Mark = null;
    return (s: State): Mark => {
      // If none of this view's sessions are working, transcript chunks cannot change `resting`, so skip recomputing.
      if (
        !prevHasWorking &&
        s.records === prevRecords &&
        s.pending === prevPending &&
        s.workflows === prevWorkflows &&
        s.workflowsBySession === prevWfBySession
      ) {
        return prevMark;
      }
      prevRecords = s.records;
      prevPending = s.pending;
      prevWorkflows = s.workflows;
      prevWfBySession = s.workflowsBySession;
      prevHasWorking = ids.some((id) => s.records[id]?.status === "working");
      const next = markOf(s, ids);
      if (sameMark(next, prevMark)) return prevMark;
      prevMark = next;
      return next;
    };
  }, [ids]);
  const mark = useStore(selectMark);
  const unread = useStore((s) => ids.some((id) => s.unread[id]));
  // Candidates of one comparison share a title: it is said once, with how many there are
  const same = titles.length > 1 && titles.every((title) => title === titles[0]);
  const shown = tab.name ? [tab.name] : same ? [titles[0]] : titles.slice(0, Math.min(NAMED, Math.max(1, front)));
  const more = tab.name ? 0 : same ? titles.length : titles.length - shown.length;
  const label = tab.name ?? (titles.join(", ") || t("app.emptyView"));
  return { ids, titles, agents, mark, unread, same, shown, more, label, split };
}

function Names({ view }: { view: ReturnType<typeof useView> }) {
  const t = useT();
  return (
    <>
      {view.split && <Columns2 className="size-3.5 shrink-0" aria-hidden />}
      <span className="flex shrink-0 items-center gap-1">
        {view.agents.slice(0, 3).map((agent) => (
          <ProviderLogo key={agent} agent={agent} className="size-3.5 shrink-0" />
        ))}
      </span>
      {view.shown.length === 0 && <span className="truncate">{t("app.emptyView")}</span>}
      {view.shown.map((title, i) => (
        <span key={i} className={cn("min-w-0 truncate", i > 0 && "border-l pl-1.5")}>
          {title}
        </span>
      ))}
      {view.more > 0 && (
        <span className="shrink-0 font-mono tabular-nums">
          {view.same ? "×" : "+"}
          {view.more}
        </span>
      )}
      {view.mark && <StatusIcon {...view.mark} className="size-3" />}
      {view.unread && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-foreground" />}
    </>
  );
}

const View = memo(function View({ tab, others }: { tab: ViewTab; others: boolean }) {
  const t = useT();
  const view = useView(tab);
  // On the other screens none is current: a click goes Home, to that view
  const home = useStore(atHome);
  const current = tab.view === null && home;
  const [editing, setEditing] = useState(false);
  const cancelled = useRef(false);
  const renamePicked = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const { openEmptyView, showView, closeView, closeOtherViews, renameView, renameSession } = useStore.getState();
  // Its only session is what the tab names, so that is what gets renamed
  const only = !tab.name && view.ids.length === 1 && useStore.getState().records[view.ids[0]] ? view.ids[0] : null;

  useEffect(() => {
    if (current) root.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current]);

  const edit = () => {
    cancelled.current = false;
    setEditing(true);
  };
  const save = (value: string) => {
    setEditing(false);
    const name = value.trim();
    if (cancelled.current) return;
    if (!only) renameView(tab.id, name);
    else if (name && name !== view.titles[0]) void renameSession(only, name);
  };

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div
          ref={root}
          data-view-tab={tab.id}
          data-current={current}
          className={cn(
            "group flex h-7 max-w-72 min-w-28 shrink items-center rounded-md border text-xs",
            current ? "bg-accent text-foreground" : "border-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground",
          )}
        >
          {editing ? (
            <input
              aria-label={t("app.viewName")}
              defaultValue={only ? view.titles[0] : (tab.name ?? "")}
              placeholder={only ? undefined : view.titles.join(", ")}
              ref={focusAndSelect}
              {...PLAIN_TEXT}
              onKeyDown={(e) => {
                if (isImeKey(e)) return;
                if (e.key === "Escape") cancelled.current = true;
                else if (e.key !== "Enter") return;
                e.preventDefault();
                e.currentTarget.blur();
              }}
              onBlur={(e) => save(e.currentTarget.value)}
              className="mx-1 w-48 min-w-0 rounded-sm bg-background px-1 outline outline-ring"
            />
          ) : (
            <button
              type="button"
              data-drag-ok
              onPointerDown={(e) => others && startDrag(e, () => ({ kind: "view", id: tab.id, title: view.label }))}
              aria-current={current ? "true" : undefined}
              title={tab.name ? `${tab.name}\n${view.titles.join("\n")}` : view.titles.join("\n") || undefined}
              onClick={() => showView(tab.id)}
              onDoubleClick={edit}
              onAuxClick={(e) => e.button === 1 && closeView(tab.id)}
              className="flex h-full min-w-0 grow items-center gap-1.5 rounded-md pl-2"
            >
              <Names view={view} />
            </button>
          )}
          <button
            type="button"
            title={t("app.closeView", { title: view.label })}
            aria-label={t("app.closeView", { title: view.label })}
            onClick={() => closeView(tab.id)}
            className={cn(
              "mx-0.5 flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-foreground focus-visible:opacity-100",
              !current && "opacity-0 group-hover:opacity-100",
            )}
          >
            <X className="size-3" aria-hidden />
          </button>
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          onKeyDown={pickByKey}
          className="z-[80] flex min-w-52 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground shadow-md"
          onCloseAutoFocus={(e) => {
            if (!renamePicked.current) return;
            renamePicked.current = false;
            e.preventDefault();
          }}
        >
          <ContextMenu.Item className={MENU_ITEM} onSelect={() => closeView(tab.id)}>
            <X className="size-3.5 text-muted-foreground" aria-hidden />
            {t("common.close")}
          </ContextMenu.Item>
          <ContextMenu.Item className={MENU_ITEM} disabled={!others} onSelect={() => closeOtherViews(tab.id)}>
            <ListX className="size-3.5 text-muted-foreground" aria-hidden />
            {t("app.closeOtherViews")}
          </ContextMenu.Item>
          <MenuDivider />
          <ContextMenu.Item
            className={MENU_ITEM}
            onSelect={() => {
              renamePicked.current = true;
              edit();
            }}
          >
            <Pencil className="size-3.5 text-muted-foreground" aria-hidden />
            {t(only ? "sessionMenu.rename" : "app.renameView")}
          </ContextMenu.Item>
          <MenuDivider />
          <ContextMenu.Item className={MENU_ITEM} onSelect={openEmptyView}>
            <Plus className="size-3.5 text-muted-foreground" aria-hidden />
            {t("app.newView")}
          </ContextMenu.Item>
          <SplitItems
            onSplit={(edge) => {
              showView(tab.id);
              const now = useStore.getState();
              now.focusPane(now.splitPane(now.focusedPane, edge, null));
            }}
          />
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
});

function ListItem({ tab }: { tab: ViewTab }) {
  const view = useView(tab);
  const home = useStore(atHome);
  return (
    <DropdownMenu.CheckboxItem
      checked={tab.view === null && home}
      onSelect={() => useStore.getState().showView(tab.id)}
      className={cn(MENU_ITEM, "max-w-96 gap-1.5 data-[state=checked]:bg-accent/60")}
    >
      <Names view={view} />
    </DropdownMenu.CheckboxItem>
  );
}

export function ViewTabs() {
  const t = useT();
  const tabs = useStore((s) => s.viewTabs);
  return (
    <div data-tauri-drag-region className="flex h-full min-w-0 items-center gap-1 pr-10 pl-2">
      <nav
        data-tauri-drag-region
        data-view-bar
        aria-label={t("app.views")}
        className="flex h-full min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]"
      >
        {tabs.map((tab) => (
          <View key={tab.id} tab={tab} others={tabs.length > 1} />
        ))}
      </nav>
      <button
        type="button"
        title={t("app.newView")}
        aria-label={t("app.newView")}
        onClick={() => useStore.getState().openEmptyView()}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <Plus className="size-3.5" aria-hidden />
      </button>
      {tabs.length > 1 && (
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              title={t("app.allViews")}
              aria-label={t("app.allViews")}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent"
            >
              <ChevronDown className="size-3.5" aria-hidden />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              align="end"
              sideOffset={4}
              className="z-[80] flex max-h-[70vh] min-w-56 flex-col gap-0.5 overflow-y-auto nested-surface-1 border bg-popover text-popover-foreground shadow-md"
            >
              {tabs.map((tab) => (
                <ListItem key={tab.id} tab={tab} />
              ))}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      )}
    </div>
  );
}
