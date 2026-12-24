import {
  BrushCleaning,
  Bell,
  ChevronLeft,
  CircleArrowUp,
  RefreshCw,
  ExternalLink,
  FolderGit2,
  FolderOpen,
  GitCompare,
  HardDrive,
  Info,
  Keyboard,
  Palette,
  MessagesSquare,
  SlidersHorizontal,
  Plug,
  Smartphone,
} from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState } from "react";

import { Switch } from "@/components/ui/switch";
import { useT, LANGS, type Lang, type MessageKey } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { isMac, isWindows } from "@/lib/platform";
import type { AppInfo, AppSettings, EditorChoice, MarkdownMode, SettingsView as Paths } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  DEFAULT_QUOTA_SUMMARY_COUNT,
  DEFAULT_QUOTA_SUMMARY_WINDOW,
  QUOTA_SUMMARY_COUNTS,
  QUOTA_SUMMARY_WINDOWS,
  type QuotaSummaryWindow,
} from "@/state/quotaSummary";
import { useStore } from "@/state/store";
import { Keys } from "./Keys";
import { Segmented } from "./Segmented";
import { ShortcutSettings } from "./ShortcutSettings";
import { RepoSettings } from "./RepoSettings";
import { WorktreeCleanup } from "./WorktreeCleanup";
import { RemoteSettings } from "./RemoteSettings";
import { SharedMcp } from "./SharedMcp";
import { ThemePicker } from "./ThemePicker";
import { checkForUpdate, downloadPercent, downloadUpdate, showUpdatePrompt, useUpdate } from "@/state/update";
import { bytes } from "@/lib/format";
import { agentName, ModeIcon, modeLabel, ProfileOption, ProviderLogo, Spinner } from "./icons";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SCALES } from "@/lib/scale";
import { isPluginTheme, usePluginThemes } from "@/lib/theme";
import { PlyfoldMark } from "./Logo";

// The labels for auto and the OS file manager are resolved at render time (the language can change)
const EDITORS: { value: EditorChoice; label: string | null }[] = [
  { value: "auto", label: null },
  { value: "zed", label: "Zed" },
  { value: "cursor", label: "Cursor" },
  { value: "code", label: "VS Code" },
  { value: "finder", label: null },
];
const STALL = [60, 120, 300, 600];
/** Minutes before an idle session is suspended (0: never) */
const SUSPEND = [0, 5, 15, 30, 60];

const SECTION_KEY = "plyfold.settingsSection";

const SECTIONS: { id: string; label: MessageKey; Icon: typeof Info }[] = [
  { id: "info", label: "settings.sectionInfo", Icon: Info },
  { id: "general", label: "settings.sectionGeneral", Icon: SlidersHorizontal },
  { id: "appearance", label: "settings.sectionAppearance", Icon: Palette },
  { id: "session", label: "settings.sectionSession", Icon: MessagesSquare },
  { id: "keyboard", label: "settings.sectionKeyboard", Icon: Keyboard },
  { id: "notifications", label: "settings.sectionNotifications", Icon: Bell },
  { id: "diff", label: "settings.sectionDiff", Icon: GitCompare },
  { id: "repos", label: "settings.sectionRepos", Icon: FolderGit2 },
  { id: "worktrees", label: "settings.sectionWorktrees", Icon: BrushCleaning },
  { id: "mcp", label: "settings.sectionMcp", Icon: Plug },
  { id: "remote", label: "remote.enable", Icon: Smartphone },
  { id: "storage", label: "settings.sectionStorage", Icon: HardDrive },
];

/** Settings screen. Expands out of the sidebar's Settings item. Changes are saved immediately */
export function SettingsView() {
  const t = useT();
  const view = useStore((s) => s.settingsView);
  const close = useStore((s) => s.closeSettings);
  const settings = useStore((s) => s.settings);
  const pluginThemes = usePluginThemes();
  const themeMissing = isPluginTheme(settings.theme ?? "") && !pluginThemes.some((p) => p.id === settings.theme);
  const save = useStore((s) => s.saveSettings);

  const [paths, setPaths] = useState<Paths | null>(null);
  const [error, setError] = useState<string | null>(null);
  // One section at a time; the list on the left picks it (remembered for the next time settings open)
  const [current, setCurrent] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(SECTION_KEY);
      if (saved && SECTIONS.some((sec) => sec.id === saved)) return saved;
    } catch {
      // Not remembered: start from the top
    }
    return SECTIONS[0].id;
  });
  const pick = (id: string) => {
    setCurrent(id);
    try {
      localStorage.setItem(SECTION_KEY, id);
    } catch {
      // Only a convenience
    }
  };
  // Opened for one section (the sidebar's "Clean up worktrees"): show it
  const asked = view?.section;
  useEffect(() => {
    if (asked && SECTIONS.some((sec) => sec.id === asked)) setCurrent(asked);
  }, [asked, view]);
  const tabs = useRef<HTMLDivElement>(null);
  // ↑↓ move through the list (like a tab list), focusing and showing the section
  const onTabKey = (e: React.KeyboardEvent) => {
    const d = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const i = SECTIONS.findIndex((sec) => sec.id === current);
    const next = SECTIONS[(i + d + SECTIONS.length) % SECTIONS.length].id;
    pick(next);
    tabs.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
  };

  useEffect(() => {
    if (!view) return;
    setError(null);
    void api
      .getSettings()
      .then(setPaths)
      .catch(() => setPaths(null));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [view, close]);

  if (!view) return null;
  const change = (patch: Partial<AppSettings>) => {
    setError(null);
    save(patch).catch((e) => setError(String(e)));
  };

  return (
    <div data-settings-view role="dialog" aria-label={t("settings.title")} className="absolute inset-0 z-40 flex flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b pr-3 pl-2">
        <button
          type="button"
          onClick={close}
          className="flex h-7 items-center gap-1 rounded-lg pr-2 pl-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ChevronLeft className="size-4" aria-hidden />
          {t("settings.back")}
          <Keys keys={["esc"]} />
        </button>
        <span className="text-muted-foreground">/</span>
        <span className="font-medium">{t("settings.title")}</span>
      </div>

      <div className="flex min-h-0 grow">
        {/* Section list: picks the one section shown on the right */}
        <div
          ref={tabs}
          role="tablist"
          aria-orientation="vertical"
          aria-label={t("settings.title")}
          onKeyDown={onTabKey}
          className="flex w-44 shrink-0 flex-col gap-0.5 overflow-y-auto border-r px-2 py-4"
        >
          {SECTIONS.map((sec) => (
            <button
              key={sec.id}
              type="button"
              role="tab"
              id={`settings-tab-${sec.id}`}
              data-tab={sec.id}
              aria-selected={current === sec.id}
              aria-controls="settings-panel"
              tabIndex={current === sec.id ? 0 : -1}
              onClick={() => pick(sec.id)}
              className={cn(
                "flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-left text-muted-foreground hover:bg-accent hover:text-foreground",
                current === sec.id && "bg-accent text-foreground",
              )}
            >
              <sec.Icon className="size-3.5 shrink-0" aria-hidden />
              {t(sec.label)}
            </button>
          ))}
        </div>
        <div id="settings-panel" role="tabpanel" aria-labelledby={`settings-tab-${current}`} className="min-h-0 grow overflow-y-auto">
          <CurrentSection.Provider value={current}>
            <div className="mx-auto flex max-w-[640px] min-w-0 flex-col gap-10 px-6 py-8">
              <Section id="info" title={t("settings.sectionInfo")}>
                <InfoSection />
              </Section>

              <Section id="general" title={t("settings.sectionGeneral")}>
                <Row
                  label={t("settings.language")}
                  detail={settings.language === "auto" || !settings.language ? t("settings.languageAuto") : t("settings.languageFixed")}
                >
                  <Select value={settings.language ?? "auto"} onValueChange={(v) => change({ language: v as "auto" | Lang })}>
                    <SelectTrigger aria-label={t("settings.language")} className="h-8 min-w-40">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">{t("settings.auto")}</SelectItem>
                      {/* Language names are shown in their own script (the same in every UI language) */}
                      {LANGS.map((l) => (
                        <SelectItem key={l.value} value={l.value}>
                          {l.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Row>
                <Row
                  label={t("settings.sidebarDensity")}
                  detail={settings.sidebar_density === "compact" ? t("settings.sidebarCompactDetail") : t("settings.sidebarComfortableDetail")}
                >
                  <Segmented<"comfortable" | "compact">
                    label={t("settings.sidebarDensity")}
                    value={settings.sidebar_density ?? "comfortable"}
                    onChange={(v) => change({ sidebar_density: v })}
                    options={[
                      { value: "comfortable", label: <span className="px-2">{t("settings.sidebarComfortable")}</span> },
                      { value: "compact", label: <span className="px-2">{t("settings.sidebarCompact")}</span> },
                    ]}
                  />
                </Row>
                <Row
                  label={t("settings.sidebarSort")}
                  detail={settings.sidebar_sort === "manual" ? t("settings.sidebarSortManualDetail") : t("settings.sidebarSortRecentDetail")}
                >
                  <Segmented<"recent" | "manual">
                    label={t("settings.sidebarSort")}
                    value={settings.sidebar_sort ?? "recent"}
                    onChange={(v) => change({ sidebar_sort: v })}
                    options={[
                      { value: "recent", label: <span className="px-2">{t("settings.sidebarSortRecent")}</span> },
                      { value: "manual", label: <span className="px-2">{t("settings.sidebarSortManual")}</span> },
                    ]}
                  />
                </Row>
                <Row label={t("settings.statusBar")} htmlFor="st-status-bar" detail={t("settings.statusBarDetail")}>
                  <Switch id="st-status-bar" checked={settings.status_bar ?? true} onCheckedChange={(v) => change({ status_bar: v })} />
                </Row>
                <Row label={t("settings.quotaSummaryCount")} detail={t("settings.quotaSummaryCountDetail")}>
                  <Segmented<number>
                    label={t("settings.quotaSummaryCount")}
                    value={settings.quota_summary_count ?? DEFAULT_QUOTA_SUMMARY_COUNT}
                    onChange={(v) => change({ quota_summary_count: v })}
                    options={QUOTA_SUMMARY_COUNTS.map((v) => ({ value: v, label: <span className="px-1.5 font-mono tabular">{v}</span> }))}
                  />
                </Row>
                <Row label={t("settings.quotaSummaryWindow")} detail={t("settings.quotaSummaryWindowDetail")}>
                  <Segmented<QuotaSummaryWindow>
                    label={t("settings.quotaSummaryWindow")}
                    value={settings.quota_summary_window ?? DEFAULT_QUOTA_SUMMARY_WINDOW}
                    onChange={(v) => change({ quota_summary_window: v })}
                    options={QUOTA_SUMMARY_WINDOWS.map((v) => ({ value: v, label: <span className="px-2">{t(`settings.quotaWindow_${v}` as const)}</span> }))}
                  />
                </Row>
                <Row
                  label={t("settings.panelMode")}
                  detail={
                    settings.panel_mode === "subpanel"
                      ? t("settings.panelModeSubpanelDetail")
                      : settings.panel_mode === "legacy"
                        ? t("settings.panelModeLegacyDetail")
                        : t("settings.panelModeHybridDetail")
                  }
                >
                  <Segmented<"subpanel" | "hybrid" | "legacy">
                    label={t("settings.panelMode")}
                    value={settings.panel_mode ?? "hybrid"}
                    onChange={(v) => change({ panel_mode: v })}
                    options={[
                      { value: "subpanel", label: <span className="px-2">{t("settings.panelModeSubpanel")}</span> },
                      { value: "hybrid", label: <span className="px-2">{t("settings.panelModeHybrid")}</span> },
                      { value: "legacy", label: <span className="px-2">{t("settings.panelModeLegacy")}</span> },
                    ]}
                  />
                </Row>
              </Section>

              <Section id="appearance" title={t("settings.sectionAppearance")}>
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col gap-1">
                    <span className="font-medium">{t("settings.theme")}</span>
                    <span className="text-xs leading-relaxed text-muted-foreground">
                      {settings.theme === "system" ? t("settings.themeSystemDetail") : themeMissing ? t("settings.themeMissing") : t("settings.themeDetail")}
                    </span>
                  </div>
                  <ThemePicker value={settings.theme ?? "dark"} onChange={(theme) => change({ theme })} />
                </div>
                <Row label={t("settings.uiScale")} detail={t("settings.uiScaleDetail")}>
                  <Segmented<number>
                    label={t("settings.uiScale")}
                    value={settings.ui_scale ?? 100}
                    onChange={(v) => change({ ui_scale: v })}
                    options={(SCALES.includes(settings.ui_scale ?? 100) ? SCALES : [...SCALES, settings.ui_scale].sort((a, b) => a - b)).map((v) => ({
                      value: v,
                      label: <span className="px-1 font-mono tabular">{v}%</span>,
                    }))}
                  />
                </Row>
              </Section>

              <Section id="session" title={t("settings.sectionSession")}>
                <Row label={t("settings.busySend")} detail={t("settings.busySendDetail")}>
                  <Segmented<"steer" | "queue">
                    label={t("settings.busySend")}
                    value={settings.steer_while_working === false ? "queue" : "steer"}
                    onChange={(value) => change({ steer_while_working: value === "steer" })}
                    options={[
                      { value: "steer", label: <span className="px-2">{t("settings.busySendSteer")}</span> },
                      { value: "queue", label: <span className="px-2">{t("settings.busySendQueue")}</span> },
                    ]}
                  />
                </Row>
                <Row label={t("settings.workspace")} detail={settings.worktree_default ? t("settings.workspaceWorktree") : t("settings.workspaceInPlace")}>
                  <Segmented<string>
                    label={t("settings.workspace")}
                    value={settings.worktree_default ? "wt" : "direct"}
                    onChange={(v) => change({ worktree_default: v === "wt" })}
                    options={[
                      { value: "wt", label: <span className="px-2">worktree</span> },
                      { value: "direct", label: <span className="px-2">{t("settings.inPlace")}</span> },
                    ]}
                  />
                </Row>
                <Row label={t("settings.maxParallel")} detail={t("settings.maxParallelDetail")}>
                  <Segmented<number>
                    label={t("settings.maxParallel")}
                    value={settings.max_parallel ?? 2}
                    onChange={(v) => change({ max_parallel: v })}
                    options={[1, 2, 3, 4].map((v) => ({ value: v, label: <span className="px-2 font-mono tabular">{v}</span> }))}
                  />
                </Row>
                <Row label={t("settings.maxParallelChecks")} detail={t("settings.maxParallelChecksDetail")}>
                  <Segmented<number>
                    label={t("settings.maxParallelChecks")}
                    value={settings.max_parallel_checks ?? 2}
                    onChange={(v) => change({ max_parallel_checks: v })}
                    options={[1, 2, 3, 4].map((v) => ({ value: v, label: <span className="px-2 font-mono tabular">{v}</span> }))}
                  />
                </Row>
                <Row label={t("settings.resumeAfterLimit")} htmlFor="st-resume" detail={t("settings.resumeAfterLimitDetail")}>
                  <Switch id="st-resume" checked={settings.resume_after_limit ?? true} onCheckedChange={(v) => change({ resume_after_limit: v })} />
                </Row>
                <Row label={t("settings.subagentsViaPlyfold")} htmlFor="st-subagents" detail={t("settings.subagentsViaPlyfoldDetail")}>
                  <Switch id="st-subagents" checked={settings.subagents_via_plyfold ?? true} onCheckedChange={(v) => change({ subagents_via_plyfold: v })} />
                </Row>
                <Row label={t("settings.stall")} detail={t("settings.stallDetail")}>
                  <Segmented<number>
                    label={t("settings.stall")}
                    value={settings.stall_seconds}
                    onChange={(v) => change({ stall_seconds: v })}
                    options={(STALL.includes(settings.stall_seconds) ? STALL : [...STALL, settings.stall_seconds].sort((a, b) => a - b)).map((v) => ({
                      value: v,
                      label: (
                        <span className="px-1.5 font-mono tabular">
                          {v < 60 ? t("settings.seconds", { count: v }) : t("settings.minutes", { count: v / 60 })}
                        </span>
                      ),
                    }))}
                  />
                </Row>
                <Row label={t("settings.suspendIdle")} detail={t("settings.suspendIdleDetail")}>
                  <Segmented<number>
                    label={t("settings.suspendIdle")}
                    value={settings.suspend_after_minutes ?? 15}
                    onChange={(v) => change({ suspend_after_minutes: v })}
                    options={SUSPEND.map((v) => ({
                      value: v,
                      label: <span className="px-1.5 font-mono tabular">{v === 0 ? t("settings.suspendIdleOff") : t("settings.minutes", { count: v })}</span>,
                    }))}
                  />
                </Row>
                <Row
                  label={t("settings.defaultProfile")}
                  detail={settings.default_profile ? t("settings.defaultProfileDetailFixed") : t("settings.defaultProfileDetailLast")}
                >
                  <ProfilePicker value={settings.default_profile ?? ""} onChange={(v) => change({ default_profile: v })} />
                </Row>
                <Row label={t("settings.defaultMode")} detail={t("settings.defaultModeDetail")}>
                  <ModePicker value={settings.default_mode ?? ""} onChange={(v) => change({ default_mode: v })} />
                </Row>
                <Row
                  label={t("settings.restorePanes")}
                  htmlFor="st-restore"
                  detail={settings.restore_panes === false ? t("settings.restorePanesOff") : t("settings.restorePanesOn")}
                >
                  <Switch id="st-restore" checked={settings.restore_panes !== false} onCheckedChange={(v) => change({ restore_panes: v })} />
                </Row>
                <Row
                  label={t("settings.thoughts")}
                  detail={settings.thoughts_expanded ? t("settings.thoughtsDetailExpanded") : t("settings.thoughtsDetailCollapsed")}
                >
                  <Segmented<string>
                    label={t("settings.thoughts")}
                    value={settings.thoughts_expanded ? "open" : "closed"}
                    onChange={(v) => change({ thoughts_expanded: v === "open" })}
                    options={[
                      { value: "closed", label: <span className="px-2">{t("settings.thoughtsCollapsed")}</span> },
                      { value: "open", label: <span className="px-2">{t("settings.thoughtsExpanded")}</span> },
                    ]}
                  />
                </Row>
              </Section>

              <Section id="keyboard" title={t("settings.sectionKeyboard")}>
                <Row
                  label={t("settings.sendKey")}
                  detail={settings.send_key === "cmd_enter" ? t("settings.sendCmdEnter", { mod: isMac ? "⌘" : "Ctrl+" }) : t("settings.sendEnter")}
                >
                  <Segmented<"enter" | "cmd_enter">
                    label={t("settings.sendKey")}
                    value={settings.send_key ?? "enter"}
                    onChange={(v) => change({ send_key: v })}
                    options={[
                      { value: "enter", aria: "Enter", label: <Keys keys={["enter"]} className="px-2" /> },
                      {
                        value: "cmd_enter",
                        aria: t("settings.cmdEnterAria", { mod: isMac ? "Command" : "Ctrl" }),
                        label: <Keys keys={["cmd", "enter"]} className="px-2" />,
                      },
                    ]}
                  />
                </Row>
                <div className="flex flex-col gap-1">
                  <span className="font-medium">{t("settings.shortcuts")}</span>
                  <span className="text-xs leading-relaxed text-muted-foreground">{t("settings.shortcutsDetail")}</span>
                </div>
                <ShortcutSettings onError={setError} />
              </Section>

              <Section id="notifications" title={t("settings.sectionNotifications")}>
                <Row label={t("settings.notifyTurnEnd")} htmlFor="st-notify-turn" detail={t("settings.notifyTurnEndDetail")}>
                  <Switch id="st-notify-turn" checked={settings.notify_turn_end !== false} onCheckedChange={(v) => change({ notify_turn_end: v })} />
                </Row>
                <Row label={t("settings.notifyPermission")} htmlFor="st-notify-perm" detail={t("settings.notifyPermissionDetail")}>
                  <Switch id="st-notify-perm" checked={settings.notify_permission !== false} onCheckedChange={(v) => change({ notify_permission: v })} />
                </Row>
                <Row label={t("settings.notifyWorkflow")} htmlFor="st-notify-wf" detail={t("settings.notifyWorkflowDetail")}>
                  <Switch id="st-notify-wf" checked={settings.notify_workflow !== false} onCheckedChange={(v) => change({ notify_workflow: v })} />
                </Row>
                <Row label={t("settings.notifyDelegate")} htmlFor="st-notify-delegate" detail={t("settings.notifyDelegateDetail")}>
                  <Switch id="st-notify-delegate" checked={settings.notify_delegate !== false} onCheckedChange={(v) => change({ notify_delegate: v })} />
                </Row>
                <Row label={t("settings.notifyLimit")} htmlFor="st-notify-limit" detail={t("settings.notifyLimitDetail")}>
                  <Switch id="st-notify-limit" checked={settings.notify_limit !== false} onCheckedChange={(v) => change({ notify_limit: v })} />
                </Row>
                <Row label={t("settings.notifyStalled")} htmlFor="st-notify-stalled" detail={t("settings.notifyStalledDetail")}>
                  <Switch id="st-notify-stalled" checked={settings.notify_stalled !== false} onCheckedChange={(v) => change({ notify_stalled: v })} />
                </Row>
              </Section>

              <Section id="diff" title={t("settings.sectionDiff")}>
                <Row label={t("settings.openInEditor")} detail={settings.editor === "auto" ? t("settings.editorAutoDetail") : t("settings.editorDetail")}>
                  <Segmented<EditorChoice>
                    label={t("settings.editor")}
                    value={settings.editor}
                    onChange={(editor) => change({ editor })}
                    options={EDITORS.map((e) => ({
                      value: e.value,
                      label: (
                        <span className="px-1.5">
                          {e.label ??
                            (e.value === "finder" ? (isMac ? "Finder" : isWindows ? "Explorer" : t("settings.editorFileManager")) : t("settings.auto"))}
                        </span>
                      ),
                    }))}
                  />
                </Row>
                <Row label={t("settings.markdownMode")} detail={t("settings.markdownModeDetail")}>
                  <Segmented<MarkdownMode>
                    label={t("settings.markdownMode")}
                    value={settings.markdown_mode ?? "preview"}
                    onChange={(v) => change({ markdown_mode: v })}
                    options={[
                      { value: "preview", label: <span className="px-2">{t("settings.markdownModePreview")}</span> },
                      { value: "edit", label: <span className="px-2">{t("settings.markdownModeEdit")}</span> },
                      { value: "source", label: <span className="px-2">{t("settings.markdownModeSource")}</span> },
                    ]}
                  />
                </Row>
                <Row
                  label={t("settings.cleanup")}
                  htmlFor="st-cleanup"
                  detail={settings.cleanup_after_merge ? t("settings.cleanupOn") : t("settings.cleanupOff")}
                >
                  <Switch id="st-cleanup" checked={settings.cleanup_after_merge} onCheckedChange={(v) => change({ cleanup_after_merge: v })} />
                </Row>
              </Section>

              <Section id="repos" title={t("settings.sectionRepos")}>
                <RepoSettings onError={setError} />
              </Section>

              <Section id="worktrees" title={t("settings.sectionWorktrees")}>
                <WorktreeCleanup />
              </Section>

              <Section id="mcp" title={t("settings.sectionMcp")}>
                <SharedMcp />
              </Section>

              <Section id="remote" title={t("remote.enable")}>
                <RemoteSettings enabled={settings.remote ?? false} onChange={(remote) => change({ remote })} />
              </Section>

              <Section id="storage" title={t("settings.sectionStorage")}>
                <PathRow label={t("settings.profileConfig")} path={paths?.config_path} onReveal={() => void api.revealPath("config")} />
                <PathRow label={t("settings.stateDir")} path={paths?.state_dir} onReveal={() => void api.revealPath("data")} />
                <p className="text-xs leading-relaxed text-muted-foreground">{t("settings.keychainNote")}</p>
              </Section>

              {error && <p className="text-xs whitespace-pre-wrap text-error">{t("settings.saveFailed", { error })}</p>}
            </div>
          </CurrentSection.Provider>
        </div>
      </div>
    </div>
  );
}

/** Which section is shown (only that one renders) */
const CurrentSection = createContext("info");

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  if (useContext(CurrentSection) !== id) return null;
  return (
    <section aria-label={title} className="flex flex-col gap-4">
      <h2 className="text-base font-medium">{title}</h2>
      <div className="flex flex-col gap-5">{children}</div>
    </section>
  );
}

function Row({ label, detail, htmlFor, children }: { label: string; detail?: React.ReactNode; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-6">
      <div className="flex min-w-0 grow flex-col gap-1">
        <label htmlFor={htmlFor} className="font-medium">
          {label}
        </label>
        {detail && <div className="text-xs leading-relaxed text-muted-foreground">{detail}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function PathRow({ label, path, onReveal }: { label: string; path?: string; onReveal: () => void }) {
  const t = useT();
  const revealLabel = t(isMac ? "pane.revealMac" : isWindows ? "pane.revealWindows" : "pane.revealLinux");
  return (
    <div className="flex items-center gap-4">
      <div className="flex min-w-0 grow flex-col gap-1">
        <span className="font-medium">{label}</span>
        <span className="truncate font-mono text-xs text-muted-foreground select-text" title={path}>
          {path ?? "—"}
        </span>
      </div>
      <button type="button" onClick={onReveal} className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-input px-3 hover:bg-accent">
        <FolderOpen className="size-3.5" aria-hidden />
        {revealLabel}
      </button>
    </div>
  );
}

/** Permission modes worth presetting (ids as the agents report them; the modes that skip every question are left out) */
const START_MODES = ["default", "acceptEdits", "plan", "read-only", "workspace-write"] as const;

/** Permission mode a new coding session starts in: the agent's own default, or one of the common modes */
function ModePicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const t = useT();

  const AGENT = "__agent__";
  return (
    <Select value={value || AGENT} onValueChange={(v) => onChange(v === AGENT ? "" : v)}>
      <SelectTrigger aria-label={t("settings.defaultMode")} className="h-8 min-w-40">
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper" align="end" sideOffset={6} className={cn("z-[58]")}>
        <SelectItem value={AGENT}>{t("settings.defaultModeAgent")}</SelectItem>
        {START_MODES.map((m) => (
          <SelectItem key={m} value={m}>
            <span className="flex items-center gap-1.5">
              <ModeIcon mode={m} />
              {modeLabel(m)}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Profile for new sessions: "last used" or one profile */
function ProfilePicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const t = useT();
  const profiles = useStore((s) => s.profiles);

  const LAST = "__last__";
  return (
    <Select value={value || LAST} onValueChange={(v) => onChange(v === LAST ? "" : v)}>
      <SelectTrigger aria-label={t("settings.defaultProfile")} className="h-8 min-w-40">
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper" align="end" sideOffset={6} className={cn("z-[58]")}>
        <SelectItem value={LAST}>{t("settings.defaultProfileLast")}</SelectItem>
        {profiles.map((p) => (
          <SelectItem key={p.name} value={p.name}>
            <ProfileOption profile={p} />
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Settings → Info: what this app is, its version and license, where the source is, and how the agents are started */
function InfoSection() {
  const t = useT();
  const [info, setInfo] = useState<AppInfo | null>(null);
  useEffect(() => {
    if (inTauri)
      void api
        .appInfo()
        .then(setInfo)
        .catch(() => setInfo(null));
  }, []);
  const repo = info?.repository ?? null;
  const facts: [string, React.ReactNode][] = [
    [t("settings.infoVersion"), info?.version ?? "—"],
    [t("settings.infoLicense"), info?.license ?? "—"],
    ["Tauri", info?.tauri ?? "—"],
    [info?.os_name ?? "OS", info?.os ? `${info.os} (${info.arch})` : "—"],
  ];
  return (
    <>
      <div className="flex items-center gap-4">
        <PlyfoldMark className="size-12 shrink-0" />
        <div className="flex flex-col gap-1">
          <span className="font-medium">Plyfold</span>
          <span className="text-xs leading-relaxed text-muted-foreground">{t("settings.infoTagline")}</span>
        </div>
      </div>
      <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2">
        {facts.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="m-0 font-mono text-xs leading-5 select-text tabular">{v}</dd>
          </div>
        ))}
      </dl>
      <UpdateCheck />
      {repo && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => void api.openUrl(repo)}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-input px-3 hover:bg-accent"
          >
            <ExternalLink className="size-3.5" aria-hidden />
            {t("settings.infoSource")}
          </button>
          <button
            type="button"
            onClick={() => void api.openUrl(`${repo}/issues`)}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-input px-3 hover:bg-accent"
          >
            <ExternalLink className="size-3.5" aria-hidden />
            {t("settings.infoIssues")}
          </button>
        </div>
      )}
      <div className="flex flex-col gap-2">
        <span className="font-medium">{t("settings.infoAgents")}</span>
        <span className="text-xs leading-relaxed text-muted-foreground">{t("settings.infoAgentsDetail")}</span>
        {(info?.agents ?? []).map((a) => (
          <div key={a.id} className="flex items-center gap-3">
            <span className="flex w-28 shrink-0 items-center gap-1.5">
              <ProviderLogo agent={a.id} className="size-3 text-muted-foreground" />
              {agentName(a.id)}
            </span>
            <code className="min-w-0 truncate font-mono text-xs text-muted-foreground select-text" title={a.command}>
              {a.command}
            </code>
          </div>
        ))}
        {!info && <span className="text-xs text-muted-foreground">—</span>}
      </div>
    </>
  );
}

/** Settings → Info: look for a newer version now, and install it from here */
function UpdateCheck() {
  const t = useT();
  const state = useUpdate((s) => s.state);
  if (!inTauri) return null;
  const percent = state.kind === "downloading" ? downloadPercent(state.done, state.total) : null;

  let detail: React.ReactNode;
  switch (state.kind) {
    case "checking":
      detail = t("settings.updateChecking");
      break;
    case "current":
      detail = t("settings.updateCurrent");
      break;
    case "available":
      detail = state.error ? t("settings.updateDownloadError", { error: state.error }) : t("settings.updateFound", { version: state.version });
      break;
    case "downloading":
      detail = (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span>{t("settings.updateDownloading", { version: state.version })}</span>
            <span className="shrink-0 font-mono tabular">
              {percent !== null && state.total ? `${percent}% · ${bytes(state.done)} / ${bytes(state.total)}` : state.done > 0 ? bytes(state.done) : "0%"}
            </span>
          </div>
          <div
            role="progressbar"
            aria-label={t("settings.updateDownloading", { version: state.version })}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            {percent !== null ? (
              <div className="h-full rounded-full bg-foreground/75 transition-[width] duration-150" style={{ width: `${percent}%` }} />
            ) : (
              <div className="h-full w-1/3 animate-pulse rounded-full bg-foreground/40" />
            )}
          </div>
        </div>
      );
      break;
    case "downloaded":
      detail = t(state.nextLaunch ? "settings.updateNextLaunchReady" : "settings.updateReady", { version: state.version });
      break;
    case "installing":
      detail = t("settings.updateInstalling");
      break;
    case "error":
      detail = t("settings.updateError", { error: state.message });
      break;
    default:
      detail = t(import.meta.env.DEV ? "settings.updateDev" : "settings.updateDetail");
  }

  let action: React.ReactNode;
  if (state.kind === "available" || state.kind === "downloaded") {
    const download = (
      <button
        type="button"
        onClick={() => (state.kind === "downloaded" ? showUpdatePrompt(true) : void downloadUpdate())}
        className="flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-primary-foreground hover:bg-primary/90"
      >
        <CircleArrowUp className="size-3.5" aria-hidden />
        {t(state.kind === "downloaded" ? "settings.updateRestart" : "settings.updateDownload")}
      </button>
    );
    // The offer can be hours old: look at the feed again without downloading
    action =
      state.kind === "available" ? (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void checkForUpdate()}
            aria-label={t("settings.updateCheck")}
            title={t("settings.updateCheck")}
            className="flex size-8 items-center justify-center rounded-lg border border-input hover:bg-accent"
          >
            <RefreshCw className="size-3.5" aria-hidden />
          </button>
          {download}
        </div>
      ) : (
        download
      );
  } else if (state.kind === "downloading") {
    action = (
      <button
        type="button"
        disabled
        className="flex h-8 items-center gap-1.5 rounded-lg border border-input px-3 font-mono text-xs tabular disabled:opacity-70"
      >
        <Spinner className="size-3.5" />
        {percent !== null ? `${percent}%` : state.done > 0 ? bytes(state.done) : "0%"}
      </button>
    );
  } else if (state.kind === "installing") {
    action = (
      <button type="button" disabled className="flex h-8 items-center gap-1.5 rounded-lg border border-input px-3 disabled:opacity-70">
        <Spinner className="size-3.5" />
        {t("settings.updateInstalling")}
      </button>
    );
  } else {
    action = (
      <button
        type="button"
        disabled={import.meta.env.DEV || state.kind === "checking"}
        onClick={() => void checkForUpdate()}
        className="flex h-8 items-center gap-1.5 rounded-lg border border-input px-3 hover:bg-accent disabled:opacity-50 disabled:hover:bg-transparent"
      >
        {state.kind === "checking" ? <Spinner className="size-3.5" aria-hidden /> : <RefreshCw className="size-3.5" aria-hidden />}
        {t(state.kind === "checking" ? "settings.updateChecking" : "settings.updateCheck")}
      </button>
    );
  }

  return (
    <Row label={t("settings.update")} detail={detail}>
      {action}
    </Row>
  );
}
