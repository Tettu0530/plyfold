import { useProfilesOf } from "@/state/store/links";
import {
  AppWindow,
  Bot,
  ChevronDown,
  ExternalLink,
  Globe,
  ListX,
  MessageSquarePlus,
  PanelTopClose,
  Pencil,
  Plus,
  SquareTerminal,
  Workflow,
  X,
} from "lucide-react";
import { ContextMenu, DropdownMenu } from "radix-ui";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { focusAndSelect, PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import { fileNameOf } from "@/lib/urls";
import { cn } from "@/lib/utils";
import type { Edge } from "@/state/layout";
import { tabsAt } from "@/state/paneTabs";
import {
  COMPARISON_HISTORY_PANE,
  HOME_TERMINAL,
  filePathOf,
  filesSessionOf,
  isArtifact,
  awaitsWorkflow,
  isAsking,
  isResting,
  isCompare,
  isUltra,
  ultraTargetOf,
  isDraft,
  isDiff,
  isSessionDiff,
  turnOfDiff,
  isFile,
  isFiles,
  isGit,
  isPreview,
  isSubagent,
  isTerminal,
  subagentTargetOf,
  terminalNumberOf,
  terminalSessionOf,
  useStore,
} from "@/state/store";
import { MENU_ITEM, pickByKey } from "../SessionMenu";
import { openTerminalHere } from "../TerminalButton";
import { agentName, ProviderLogo, Spinner, StatusIcon, statusLabelKey, profileOf } from "../icons";
import { startDrag } from "./dnd";
import { useWidth } from "./columnLayout";
import { MenuDivider, PaneMenu, SplitItems } from "./PaneMenu";
import { SessionPaneActions } from "./SessionPaneActions";
import { SubagentStateIcon, subagentStateLabelKey } from "./subagentStatus";

export const tabDomId = (id: string) => `tab-${encodeURIComponent(id)}`;
export const panelDomId = (id: string) => `panel-${encodeURIComponent(id)}`;

function Tab({ id, slot, selected, hasOtherTabs }: { id: string; slot: number; selected: boolean; hasOtherTabs: boolean }) {
  const t = useT();
  const record = useStore((s) => s.records[id]);
  // Only the subagent's info and whether it asks for permission: its transcript changes on every streamed chunk
  const subagentInfo = useStore((s) => (isSubagent(id) ? s.subagents[id]?.info : undefined));
  const subagentAsks = useStore((s) => (isSubagent(id) ? (s.subagents[id]?.permissions.length ?? 0) > 0 : false));
  const subagent = subagentInfo ? { info: subagentInfo, asks: subagentAsks } : undefined;
  const subagentParent = useStore((s) => {
    const target = subagentTargetOf(id);
    return target ? s.records[target.parentId]?.title : undefined;
  });
  const previewUrl = useStore((s) => s.previews[id]?.url);
  const pageUrl = useStore((s) => s.previews[id]?.url || s.artifacts[id]?.url);
  const filesSession = useStore((s) => (isFiles(id) ? s.records[filesSessionOf(id)]?.title : undefined));
  const terminalScope = useStore((s) => {
    if (!isTerminal(id)) return undefined;
    const session = terminalSessionOf(id);
    return session === HOME_TERMINAL ? "~" : s.records[session]?.title;
  });
  const ultra = useStore((s) => {
    const target = ultraTargetOf(id);
    // Prefer the lightweight UltraRun summary so log/audit/token ticks do not redraw the tab label
    return target ? (target.workflowId in s.ultraRuns ? s.ultraRuns[target.workflowId] : s.workflows[target.workflowId]) : undefined;
  });
  const asking = useStore((s) => isAsking(s.pending[id]));
  const resting = useStore((s) => isResting(s.sessions[id]));
  // A workflow waiting to be allowed reads as a permission request
  const allowing = useStore((s) => awaitsWorkflow(s, id));
  const status = allowing ? "awaiting_permission" : record?.status;
  const attention = useStore((s): "permission" | "question" | null => {
    if (isSubagent(id)) {
      const sub = s.subagents[id];
      return sub && (sub.permissions.length > 0 || sub.info.state === "requires_action") ? "permission" : null;
    }
    const kind = (session: string): "permission" | "question" | null => {
      const r = s.records[session];
      if (!r) return null;
      const pend = s.pending[session];
      if (pend?.permissions.length) return "permission";
      if (pend?.forms.length) return "question";
      if (r.status === "awaiting_permission" || awaitsWorkflow(s, session)) return "permission";
      return null;
    };
    if (ultra)
      return ultra.status === "pending" ? "permission" : ultra.status === "running" && ("asks" in ultra ? ultra.asks : ultra.question) ? "question" : null;
    const main = kind(id);
    if (main === "permission") return "permission";
    const side = s.sideChats[id]?.id;
    const sideKind = side ? kind(side) : null;
    if (sideKind === "permission") return "permission";
    return main ?? sideKind;
  });
  const unread = useStore((s) => !!s.unread[id]);
  const draftProfile = useStore((s) => s.drafts[id]?.profile);
  const draftAgent = useProfilesOf(draftProfile).find((p) => p.name === draftProfile)?.agent;
  const agent = record?.agent ?? draftAgent;
  const startingUltra = useStore((s) => !!(s.drafts[id]?.startingUltra ?? s.sessions[id]?.startingUltra));
  const [editing, setEditing] = useState(false);
  const selectedTab = useRef<HTMLButtonElement>(null);
  const cancelledRename = useRef(false);
  // Set when Rename is picked from the menu: the menu must not give focus back to the tab, or it takes it from the field
  const renamePicked = useRef(false);
  const openTab = () => useStore.getState().selectTab(id, slot);
  const closeTab = () => useStore.getState().closeTab(slot, id);
  // The tab moves to the new pane; a pane's only tab stays, with an empty pane beside it
  const split = (edge: Edge) => {
    const s = useStore.getState();
    if (tabsAt(s, slot).length > 1) s.dropTab(id, slot, edge);
    else s.focusPane(s.splitPane(slot, edge, null));
  };
  const closeTabs = (keep?: string) => {
    const s = useStore.getState();
    s.closeTabs(
      slot,
      tabsAt(s, slot).filter((tab) => tab !== keep),
    );
  };
  const title =
    record?.title ||
    (isSubagent(id)
      ? subagent?.info.title || t("subagent.defaultTitle")
      : isDraft(id)
        ? t("draft.title")
        : isPreview(id)
          ? previewUrl || t("pane.previewNew")
          : isArtifact(id)
            ? t("pane.artifact")
            : isGit(id)
              ? t("pane.git")
              : isDiff(id)
                ? t(isSessionDiff(id) ? "diff.branchChanges" : turnOfDiff(id) ? "diff.turnChanges" : "diff.diffTab")
                : isFiles(id)
                  ? filesSession
                    ? t("pane.filesTab", { title: filesSession })
                    : t("pane.files")
                  : isFile(id)
                    ? fileNameOf(filePathOf(id))
                    : isTerminal(id)
                      ? t("pane.terminalTab", { n: terminalNumberOf(id) })
                      : id === COMPARISON_HISTORY_PANE
                        ? t("compare.history")
                        : isCompare(id)
                          ? t("compare.title")
                          : isUltra(id)
                            ? (ultra?.title ?? t("subagent.ultraTitle"))
                            : id);

  const tabLabel = attention === "question" ? t("pane.tabQuestion", { title }) : attention ? t("pane.tabAttention", { title }) : title;
  const profile = record && agentName(record.agent);
  const subagentStateText = subagent
    ? t(subagentStateLabelKey(subagent.info.state, subagent.info.stop_reason, subagent.asks, subagent.info.handed_back))
    : null;
  const detail =
    record && profile
      ? `${t("pane.profileTitle", { agent: profile, profile: profileOf(record) })} · ${t(statusLabelKey(status ?? record.status, record.chat, asking, resting))}`
      : isSubagent(id)
        ? subagentParent && subagentStateText
          ? t("subagent.tabDetail", { parent: subagentParent, state: subagentStateText })
          : (subagentParent ?? subagentStateText ?? undefined)
        : isFile(id)
          ? filePathOf(id)
          : terminalScope;

  useEffect(() => {
    const tab = selectedTab.current?.closest("[data-tab-item]");
    const bar = tab?.parentElement;
    if (!selected || !tab || !bar) return;
    const item = tab.getBoundingClientRect();
    const row = bar.getBoundingClientRect();
    if (item.left < row.left) bar.scrollLeft += item.left - row.left;
    else if (item.right > row.right) bar.scrollLeft += item.right - row.right;
  }, [selected, slot]);

  const edit = () => {
    if (!record) return;
    cancelledRename.current = false;
    setEditing(true);
  };

  const save = (value: string) => {
    setEditing(false);
    const name = value.trim();
    if (!cancelledRename.current && name && name !== title) void useStore.getState().renameSession(id, name);
  };

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div data-tab-item data-selected={selected} className="pane-tab">
          {editing ? (
            <input
              aria-label={t("pane.renameLabel")}
              defaultValue={title}
              ref={focusAndSelect}
              {...PLAIN_TEXT}
              onKeyDown={(e) => {
                if (isImeKey(e)) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  cancelledRename.current = true;
                } else if (e.key !== "Enter") return;
                e.preventDefault();
                e.currentTarget.blur();
                requestAnimationFrame(() => selectedTab.current?.focus({ preventScroll: true }));
              }}
              onBlur={(e) => save(e.currentTarget.value)}
              className="mx-1 min-w-0 max-w-40 rounded-sm bg-background px-1 text-xs outline outline-ring"
            />
          ) : (
            <button
              ref={selectedTab}
              type="button"
              id={tabDomId(id)}
              role="tab"
              aria-controls={panelDomId(id)}
              aria-selected={selected}
              aria-label={attention ? tabLabel : undefined}
              title={detail ? `${tabLabel}\n${detail}` : tabLabel}
              tabIndex={selected ? 0 : -1}
              data-pane-tab
              draggable={false}
              onClick={openTab}
              onPointerDown={(e) => startDrag(e, () => ({ kind: "tab", id, title, agent: record?.agent }))}
              onDoubleClick={edit}
              onKeyDown={(e) => {
                if (e.key === "F2" && record) {
                  e.preventDefault();
                  edit();
                }
                if (e.key === "Delete" && !isImeKey(e)) {
                  e.preventDefault();
                  closeTab();
                  requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-pane-index="${slot}"] [role=tab][aria-selected=true]`)?.focus());
                }
              }}
              className="pane-tab-label max-w-40 cursor-grab"
            >
              {agent && !startingUltra && <ProviderLogo agent={agent} className="size-3.5 shrink-0" />}
              {(isUltra(id) || startingUltra) &&
                (startingUltra || ultra?.status === "running" ? (
                  <Spinner className="size-3.5 shrink-0 text-working" aria-hidden />
                ) : (
                  <Workflow className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                ))}
              {isSubagent(id) && <Bot className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
              {isSubagent(id) &&
                subagent &&
                (subagent.info.state === "running" || subagent.info.state === "waiting" || subagent.info.state === "requires_action" || subagent.asks) && (
                  <SubagentStateIcon
                    state={subagent.info.state}
                    stopReason={subagent.info.stop_reason}
                    hasPermission={subagent.asks}
                    handedBack={subagent.info.handed_back}
                    className="size-3"
                  />
                )}
              {record && status && !startingUltra && status !== "idle" && status !== "suspended" && status !== "closed" && (
                <StatusIcon status={status} chat={record.chat} asking={asking} resting={resting} />
              )}
              <span className="truncate">{title}</span>
              {(attention || unread) && <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", attention ? "bg-permission" : "bg-foreground")} />}
            </button>
          )}
          <button type="button" onClick={closeTab} title={t("pane.closeTab", { title })} aria-label={t("pane.closeTab", { title })} className="pane-tab-close">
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
          <ContextMenu.Item className={MENU_ITEM} onSelect={closeTab}>
            <X className="size-3.5 text-muted-foreground" aria-hidden />
            {t("common.close")}
          </ContextMenu.Item>
          <ContextMenu.Item className={MENU_ITEM} disabled={!hasOtherTabs} onSelect={() => closeTabs(id)}>
            <PanelTopClose className="size-3.5 text-muted-foreground" aria-hidden />
            {t("pane.closeOtherTabs")}
          </ContextMenu.Item>
          <ContextMenu.Item className={MENU_ITEM} onSelect={() => closeTabs()}>
            <ListX className="size-3.5 text-muted-foreground" aria-hidden />
            {t("pane.closeAllTabs")}
          </ContextMenu.Item>
          {record && (
            <>
              <MenuDivider />
              <ContextMenu.Item
                className={MENU_ITEM}
                onSelect={() => {
                  renamePicked.current = true;
                  edit();
                }}
              >
                <Pencil className="size-3.5 text-muted-foreground" aria-hidden />
                {t("sessionMenu.rename")}
              </ContextMenu.Item>
            </>
          )}
          <MenuDivider />
          <SplitItems onSplit={split} />
          {record && (
            <>
              <MenuDivider />
              <ContextMenu.Item className={MENU_ITEM} onSelect={() => void useStore.getState().openInNewView(id).catch(console.error)}>
                <AppWindow className="size-3.5 text-muted-foreground" aria-hidden />
                {t("sessionMenu.openInNewView")}
              </ContextMenu.Item>
            </>
          )}
          {pageUrl && (
            <>
              <MenuDivider />
              <ContextMenu.Item
                className={MENU_ITEM}
                onSelect={() => {
                  if (inTauri) void api.openUrl(pageUrl).catch(() => {});
                  else window.open(pageUrl, "_blank", "noopener");
                }}
              >
                <ExternalLink className="size-3.5 text-muted-foreground" aria-hidden />
                {t("pane.previewExternal")}
              </ContextMenu.Item>
            </>
          )}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

/** What else a new tab can be: the choices that open in this pane */
function AddMenu({ slot }: { slot: number }) {
  const t = useT();
  const here = (open: () => unknown) => () => {
    useStore.getState().focusPane(slot);
    void open();
  };
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" title={t("pane.newTab")} aria-label={t("pane.newTab")} className="pane-tab-add w-5 data-[state=open]:bg-accent">
          <ChevronDown className="size-3" aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={2}
          className="z-[80] flex min-w-48 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground shadow-[0_8px_24px_var(--shadow-color)]"
        >
          <DropdownMenu.Item className={MENU_ITEM} onSelect={() => useStore.getState().newDraft(undefined, slot, true)}>
            <MessageSquarePlus className="size-3.5 text-muted-foreground" aria-hidden />
            {t("pane.newSession")}
          </DropdownMenu.Item>
          {inTauri && (
            <DropdownMenu.Item className={MENU_ITEM} onSelect={here(openTerminalHere)}>
              <SquareTerminal className="size-3.5 text-muted-foreground" aria-hidden />
              {t("pane.newShell")}
            </DropdownMenu.Item>
          )}
          <DropdownMenu.Item className={MENU_ITEM} onSelect={here(() => useStore.getState().openPreview("", "app:browser"))}>
            <Globe className="size-3.5 text-muted-foreground" aria-hidden />
            {t("pane.previewNew")}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function PaneTabBar({ slot, tabs, selected }: { slot: number; tabs: readonly string[]; selected: string | null }) {
  const t = useT();
  const focused = useStore((s) => s.focusedPane === slot);
  const record = useStore((s) => (selected ? s.sessions[selected]?.record : undefined));
  const header = useRef<HTMLDivElement>(null);
  const width = useWidth(header);
  const onTabKey = (e: KeyboardEvent) => {
    if (!selected || (e.target as HTMLElement).getAttribute("role") !== "tab" || e.altKey || e.metaKey || e.ctrlKey) return;
    const index = tabs.indexOf(selected);
    const next =
      e.key === "ArrowLeft"
        ? (index + tabs.length - 1) % tabs.length
        : e.key === "ArrowRight"
          ? (index + 1) % tabs.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? tabs.length - 1
              : -1;
    if (next < 0) return;
    e.preventDefault();
    const id = tabs[next];
    useStore.getState().selectTab(id, slot);
    document.getElementById(tabDomId(id))?.focus({ preventScroll: true });
  };

  return (
    <PaneMenu slot={slot}>
      <div ref={header} onMouseDown={() => useStore.getState().focusPane(slot)} className={cn("pane-tab-strip", focused && "bg-accent/45")}>
        <div
          data-pane-tabbar
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("[data-tab-item]")) return;
            startDrag(e, () => ({
              kind: "pane",
              slot,
              title: record?.title ?? t("pane.tabs", { n: slot + 1 }),
              agent: record?.agent,
            }));
          }}
          className="flex min-w-0 flex-1 cursor-grab"
        >
          <div
            role={tabs.length > 0 ? "tablist" : undefined}
            aria-label={tabs.length > 0 ? t("pane.tabs", { n: slot + 1 }) : undefined}
            onKeyDown={onTabKey}
            className="pane-tab-list"
          >
            {tabs.map((id) => (
              <Tab key={id} id={id} slot={slot} selected={selected === id} hasOtherTabs={tabs.length > 1} />
            ))}
          </div>
          <button
            type="button"
            title={t("pane.newSession")}
            aria-label={t("pane.newSession")}
            onClick={() => useStore.getState().newDraft(undefined, slot, true)}
            className="pane-tab-add"
          >
            <Plus className="size-3.5" aria-hidden />
          </button>
          <AddMenu slot={slot} />
        </div>
        <div data-pane-actions={slot} className="flex min-w-0 shrink items-center gap-0.5 pr-1 empty:hidden" />
        {selected && record && <SessionPaneActions key={selected} id={selected} compact={width < 480} />}
      </div>
    </PaneMenu>
  );
}
