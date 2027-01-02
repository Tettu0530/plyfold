import { plainOf } from "@/lib/computerMark";
import { useProfilesOf } from "@/state/store/links";
import { isStopped } from "@/lib/types";
import {
  AppWindow,
  ArrowRightLeft,
  BrushCleaning,
  Download,
  GitFork,
  ListRestart,
  Moon,
  Pencil,
  Pin,
  PinOff,
  Play,
  Repeat2,
  RotateCw,
  Square,
  Trash2,
} from "lucide-react";
import { ContextMenu } from "radix-ui";
import { useRef, useState } from "react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { hasExportableContent, markdownFilename, transcriptToMarkdown } from "@/lib/exportMarkdown";
import type { SessionRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { restoreTranscript, useStore } from "@/state/store";
import { ProfileOption } from "./icons";
import { Keys } from "./Keys";

export const MENU_ITEM =
  "flex h-7 cursor-default items-center gap-2 rounded-md px-2 text-sm outline-none select-none data-[disabled]:opacity-40 data-[highlighted]:bg-accent";

/** Single-letter shortcut shown at the right of a menu item */
export const Shortcut = ({ k }: { k: string }) => <Keys keys={[k]} className="ml-auto pl-4 opacity-70" />;

/**
 * Keys that pick menu items while the menu is open: R rename, V open in a new view, S stop, Z suspend or resume, E restart the agent, F fork, C clean up worktrees, X export Markdown, D delete. In the fork options N uses a new
 * worktree and W keeps this workspace. In the export options X omits command output and O includes it. In the delete options W also removes the worktree, D deletes the record only
 * (pressing D twice keeps the worktree) and esc goes back. A key clicks the item marked with data-key, so it behaves
 * exactly like choosing it with the pointer
 */
export function pickByKey(e: React.KeyboardEvent<HTMLDivElement>) {
  if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return;
  const item = e.currentTarget.querySelector<HTMLElement>(`[data-key="${e.key.toLowerCase()}"]:not([data-disabled])`);
  if (!item) return;
  // Stop Radix's type-ahead from also moving the highlight
  e.preventDefault();
  item.click();
}

/** Close an open Radix menu as the esc key would (the menu has no controlled open state) */
function dismiss(el: HTMLElement | null) {
  el?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
}

/** Context menu for sidebar rows: rename, stop, suspend or resume, delete (with a choice to keep the worktree) */
export function SessionMenu({ record, onRename, children }: { record: SessionRecord; onRename: () => void; children: React.ReactNode }) {
  const t = useT();
  const { stopSession, suspendSession, restartSession, reopen, trashSession, forkSession, handOver, rerunSession, arrangeSessions } = useStore.getState();
  const content = useRef<HTMLDivElement>(null);
  const [suspending, setSuspending] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [exporting, setExporting] = useState<"without" | "with" | null>(null);
  const profiles = useProfilesOf(record.id);
  const [view, setView] = useState<"main" | "fork" | "hand" | "rerun" | "model" | "confirm" | "export">("main");
  // What is waiting for a yes in the confirm view, and the view a no goes back to
  const [confirm, setConfirm] = useState<{ kind: "hand" | "rerun"; profile: string; model?: string; back: "hand" | "rerun" | "model" } | null>(null);
  // The profile picked in "Run again", while its model is being chosen
  const [rerunProfile, setRerunProfile] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Set when Rename is picked: the menu must not give focus back to the row, or it takes it from the field
  const renamePicked = useRef(false);
  const running = !isStopped(record.status);
  const inTurn = record.status === "starting" || record.status === "working" || record.status === "awaiting_permission" || record.status === "stalled";
  const run = (f: () => Promise<void>) => void f().catch((e) => setError(String(e)));
  const forkHint = !record.acp_session_id ? t("sessionMenu.forkNeedsConversation") : inTurn ? t("sessionMenu.forkBusy") : undefined;
  // Handing over takes the work, so it needs a workspace; a turn in progress has to end first
  const canHand = !!record.repo_path && !record.chat && !inTurn;
  // Running again needs a worktree to compare against (and a finished turn)
  const canRerun = !!record.worktree_path && !record.chat && !record.review && !record.side_of && !inTurn;
  const rerun = (profile: string, model?: string) => run(() => rerunSession(record.id, profile, model));
  const ask = (next: NonNullable<typeof confirm>) => {
    setConfirm(next);
    setView("confirm");
  };
  const exportMarkdown = (includeCommandOutput: boolean) => {
    setError(null);
    setExporting(includeCommandOutput ? "with" : "without");
    void (async () => {
      const live = useStore.getState().sessions[record.id];
      const useLive = running && live?.historyLoaded && (live.whole || !live.transcript.items.some((item) => item.kind === "reset"));
      const items = useLive ? live.transcript.items : (await restoreTranscript(record.id, true)).transcript.items;
      const options = { includeCommandOutput };
      if (!hasExportableContent(items, options)) {
        setError(t("sessionMenu.exportEmpty"));
        return;
      }
      const markdown = transcriptToMarkdown(record, items, options);
      await api.saveMarkdownFile(markdownFilename(record.title), markdown);
      dismiss(content.current);
    })()
      .catch((err) => setError(String(err)))
      .finally(() => setExporting(null));
  };
  // The models a profile offered last time it ran (nothing to choose when it has not run yet)
  const models = useStore((s) => (rerunProfile ? s.infoCache[rerunProfile]?.config.find((o) => o.category === "model")?.choices : undefined)) ?? [];
  // The menu expands out of the right-clicked row and shrinks back into it on close

  return (
    <ContextMenu.Root
      onOpenChange={(o) => {
        if (!o) {
          setView("main");
          setError(null);
        }
      }}
    >
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          ref={content}
          className={cn(
            "z-[80] flex min-w-52 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground shadow-[0_8px_24px_var(--shadow-color)]",
          )}
          onCloseAutoFocus={(e) => {
            if (!renamePicked.current) return;
            renamePicked.current = false;
            e.preventDefault();
          }}
          onKeyDown={(e) => {
            // esc in the delete options goes back to the first menu instead of closing it
            if (view !== "main" && e.key === "Escape") {
              e.preventDefault();
              setView("main");
              return;
            }
            pickByKey(e);
          }}
        >
          {view === "main" ? (
            <>
              <ContextMenu.Item data-key="v" className={MENU_ITEM} onSelect={() => run(() => useStore.getState().openInNewView(record.id))}>
                <AppWindow className="size-3.5 text-muted-foreground" aria-hidden />
                {t("sessionMenu.openInNewView")}
                <Shortcut k="v" />
              </ContextMenu.Item>
              <ContextMenu.Separator className="my-0.5 h-px bg-border" />
              <ContextMenu.Item
                data-key="r"
                className={MENU_ITEM}
                onSelect={() => {
                  renamePicked.current = true;
                  onRename();
                }}
              >
                <Pencil className="size-3.5 text-muted-foreground" aria-hidden />
                {t("sessionMenu.rename")}
                <Shortcut k="r" />
              </ContextMenu.Item>
              <ContextMenu.Item
                data-key="p"
                className={MENU_ITEM}
                onSelect={() => run(() => arrangeSessions([{ id: record.id, pinned: record.pinned_at == null, rank: null }]))}
              >
                {record.pinned_at == null ? (
                  <Pin className="size-3.5 text-muted-foreground" aria-hidden />
                ) : (
                  <PinOff className="size-3.5 text-muted-foreground" aria-hidden />
                )}
                {record.pinned_at == null ? t("sessionMenu.pin") : t("sessionMenu.unpin")}
                <Shortcut k="p" />
              </ContextMenu.Item>
              <ContextMenu.Separator className="my-0.5 h-px bg-border" />
              {/* What acts on the running agent, apart from what is done with the session */}
              <ContextMenu.Item data-key="s" className={MENU_ITEM} disabled={!running} onSelect={() => run(() => stopSession(record.id))}>
                <Square className="size-3.5 text-muted-foreground" aria-hidden />
                {t("sessionMenu.stop")}
                <Shortcut k="s" />
              </ContextMenu.Item>
              {record.status === "suspended" ? (
                <ContextMenu.Item data-key="z" className={MENU_ITEM} onSelect={() => run(() => reopen(record.id))}>
                  <Play className="size-3.5 text-muted-foreground" aria-hidden />
                  {t("sessionMenu.resume")}
                  <Shortcut k="z" />
                </ContextMenu.Item>
              ) : (
                <ContextMenu.Item
                  data-key="z"
                  className={MENU_ITEM}
                  disabled={!running || suspending}
                  onSelect={(e) => {
                    // The menu stays open until the agent has stopped, to say why if it cannot be suspended now
                    e.preventDefault();
                    setError(null);
                    setSuspending(true);
                    void suspendSession(record.id)
                      .then(() => dismiss(content.current))
                      .catch((err) => setError(String(err)))
                      .finally(() => setSuspending(false));
                  }}
                >
                  <Moon className="size-3.5 text-muted-foreground" aria-hidden />
                  {t("sessionMenu.suspend")}
                  <Shortcut k="z" />
                </ContextMenu.Item>
              )}
              <ContextMenu.Item
                data-key="e"
                className={MENU_ITEM}
                disabled={inTurn || restarting}
                title={t("sessionMenu.restartHint")}
                onSelect={(e) => {
                  // Like suspending: the menu stays open until the agent is back, to say why if it cannot restart now
                  e.preventDefault();
                  setError(null);
                  setRestarting(true);
                  void restartSession(record.id)
                    .then(() => dismiss(content.current))
                    .catch((err) => setError(String(err)))
                    .finally(() => setRestarting(false));
                }}
              >
                <RotateCw className="size-3.5 text-muted-foreground" aria-hidden />
                {restarting ? t("sessionMenu.restarting") : t("sessionMenu.restart")}
                <Shortcut k="e" />
              </ContextMenu.Item>
              <ContextMenu.Item
                data-key="a"
                className={MENU_ITEM}
                disabled={!canRerun}
                title={inTurn ? t("sessionMenu.forkBusy") : undefined}
                onSelect={(e) => {
                  e.preventDefault();
                  setView("rerun");
                }}
              >
                <Repeat2 className="size-3.5 text-muted-foreground" aria-hidden />
                {t("sessionMenu.rerun")}
                <Shortcut k="a" />
              </ContextMenu.Item>
              {record.worktree_path && !record.chat && (
                <ContextMenu.Item className={MENU_ITEM} onSelect={() => run(() => api.rerunSetup(record.id))}>
                  <ListRestart className="size-3.5 text-muted-foreground" aria-hidden />
                  {t("sessionMenu.rerunSetup")}
                </ContextMenu.Item>
              )}
              <ContextMenu.Separator className="my-0.5 h-px bg-border" />
              <ContextMenu.Item
                data-key="f"
                className={MENU_ITEM}
                onSelect={(e) => {
                  e.preventDefault();
                  setView("fork");
                }}
              >
                <GitFork className="size-3.5 text-muted-foreground" aria-hidden />
                {t("sessionMenu.fork")}
                <Shortcut k="f" />
              </ContextMenu.Item>
              <ContextMenu.Item
                data-key="h"
                className={MENU_ITEM}
                disabled={!canHand}
                title={inTurn ? t("sessionMenu.forkBusy") : undefined}
                onSelect={(e) => {
                  e.preventDefault();
                  setView("hand");
                }}
              >
                <ArrowRightLeft className="size-3.5 text-muted-foreground" aria-hidden />
                {t("sessionMenu.handOver")}
                <Shortcut k="h" />
              </ContextMenu.Item>
              {record.worktree_path && !record.chat && (
                <ContextMenu.Item data-key="c" className={MENU_ITEM} onSelect={() => useStore.getState().openRepos()}>
                  <BrushCleaning className="size-3.5 text-muted-foreground" aria-hidden />
                  {t("sessionMenu.cleanUpWorktrees")}
                  <Shortcut k="c" />
                </ContextMenu.Item>
              )}
              <ContextMenu.Item
                data-key="x"
                className={MENU_ITEM}
                onSelect={(e) => {
                  e.preventDefault();
                  setError(null);
                  setView("export");
                }}
              >
                <Download className="size-3.5 text-muted-foreground" aria-hidden />
                {t("sessionMenu.exportMarkdown")}
                <Shortcut k="x" />
              </ContextMenu.Item>
              <ContextMenu.Separator className="my-0.5 h-px bg-border" />
              <ContextMenu.Item
                data-key="d"
                className={cn(MENU_ITEM, "text-error data-[highlighted]:bg-error/10")}
                onSelect={() => run(() => trashSession(record.id))}
              >
                <Trash2 className="size-3.5" aria-hidden />
                {t("sessionMenu.delete")}
                <Shortcut k="d" />
              </ContextMenu.Item>
            </>
          ) : view === "fork" ? (
            <>
              <ContextMenu.Label className="px-2 pt-1 pb-1.5 text-xs text-muted-foreground">
                {forkHint ?? t("sessionMenu.forkTitle", { title: record.title })}
              </ContextMenu.Label>
              <ContextMenu.Item
                data-key="n"
                className={MENU_ITEM}
                disabled={forkHint !== undefined || !record.repo_path}
                onSelect={() => run(() => forkSession(record.id, true))}
              >
                <GitFork className="size-3.5 text-muted-foreground" aria-hidden />
                {t("sessionMenu.forkNew")}
                <Shortcut k="n" />
              </ContextMenu.Item>
              <ContextMenu.Item
                data-key="w"
                className={MENU_ITEM}
                disabled={forkHint !== undefined || running}
                title={forkHint === undefined && running ? t("sessionMenu.forkStopFirst") : undefined}
                onSelect={() => run(() => forkSession(record.id, false))}
              >
                <GitFork className="size-3.5 text-muted-foreground" aria-hidden />
                {t("sessionMenu.forkSame")}
                <Shortcut k="w" />
              </ContextMenu.Item>
              <ContextMenu.Item
                className={MENU_ITEM}
                onSelect={(e) => {
                  e.preventDefault();
                  setView("main");
                }}
              >
                {t("sessionMenu.cancel")}
                <Shortcut k="esc" />
              </ContextMenu.Item>
            </>
          ) : view === "hand" ? (
            <>
              <ContextMenu.Label className="max-w-64 px-2 pt-1 pb-1.5 text-xs leading-relaxed text-muted-foreground">
                {t("sessionMenu.handOverTitle", { title: record.title })}
              </ContextMenu.Label>
              {profiles
                .filter((p) => p.name !== record.profile)
                .map((p) => (
                  // Fire and forget: the old agent's note can take minutes; a failure is told on the session
                  <ContextMenu.Item
                    key={p.name}
                    className={MENU_ITEM}
                    onSelect={(e) => {
                      e.preventDefault();
                      ask({ kind: "hand", profile: p.name, back: "hand" });
                    }}
                  >
                    <ProfileOption profile={p} />
                  </ContextMenu.Item>
                ))}
              <ContextMenu.Item
                className={MENU_ITEM}
                onSelect={(e) => {
                  e.preventDefault();
                  setView("main");
                }}
              >
                {t("sessionMenu.cancel")}
                <Shortcut k="esc" />
              </ContextMenu.Item>
            </>
          ) : view === "rerun" ? (
            <>
              <ContextMenu.Label className="max-w-64 px-2 pt-1 pb-1.5 text-xs leading-relaxed text-muted-foreground">
                {t("sessionMenu.rerunTitle", { title: record.title })}
              </ContextMenu.Label>
              {profiles.map((p) => (
                <ContextMenu.Item
                  key={p.name}
                  className={MENU_ITEM}
                  onSelect={(e) => {
                    // A profile that offers several models asks which one next; the others start right away
                    const offered = useStore.getState().infoCache[p.name]?.config.find((o) => o.category === "model")?.choices ?? [];
                    if (offered.length > 1) {
                      e.preventDefault();
                      setRerunProfile(p.name);
                      setView("model");
                    } else {
                      e.preventDefault();
                      ask({ kind: "rerun", profile: p.name, back: "rerun" });
                    }
                  }}
                >
                  <ProfileOption profile={p} />
                </ContextMenu.Item>
              ))}
              <ContextMenu.Item
                className={MENU_ITEM}
                onSelect={(e) => {
                  e.preventDefault();
                  setView("main");
                }}
              >
                {t("sessionMenu.cancel")}
                <Shortcut k="esc" />
              </ContextMenu.Item>
            </>
          ) : view === "model" && rerunProfile ? (
            <>
              <ContextMenu.Label className="max-w-64 px-2 pt-1 pb-1.5 text-xs leading-relaxed text-muted-foreground">
                {t("sessionMenu.rerunModelTitle", { profile: plainOf(rerunProfile) })}
              </ContextMenu.Label>
              <ContextMenu.Item
                className={MENU_ITEM}
                onSelect={(e) => {
                  e.preventDefault();
                  ask({ kind: "rerun", profile: rerunProfile, back: "model" });
                }}
              >
                {t("sessionMenu.rerunDefaultModel")}
              </ContextMenu.Item>
              {models.map((m) => (
                <ContextMenu.Item
                  key={m.value}
                  className={MENU_ITEM}
                  onSelect={(e) => {
                    e.preventDefault();
                    ask({ kind: "rerun", profile: rerunProfile, model: m.value, back: "model" });
                  }}
                >
                  {m.name}
                </ContextMenu.Item>
              ))}
              <ContextMenu.Item
                className={MENU_ITEM}
                onSelect={(e) => {
                  e.preventDefault();
                  setView("rerun");
                }}
              >
                {t("sessionMenu.cancel")}
                <Shortcut k="esc" />
              </ContextMenu.Item>
            </>
          ) : view === "confirm" && confirm ? (
            <>
              <ContextMenu.Label className="max-w-64 px-2 pt-1 pb-1.5 text-xs leading-relaxed text-muted-foreground">
                {t(confirm.kind === "hand" ? "sessionMenu.handOverConfirm" : "sessionMenu.rerunConfirm", {
                  title: record.title,
                  target: confirm.model
                    ? `${plainOf(confirm.profile)} · ${models.find((m) => m.value === confirm.model)?.name ?? confirm.model}`
                    : plainOf(confirm.profile),
                })}
              </ContextMenu.Label>
              <ContextMenu.Item
                data-key="y"
                className={MENU_ITEM}
                onSelect={() => {
                  if (confirm.kind === "hand") void handOver(record.id, confirm.profile).catch(() => {});
                  else rerun(confirm.profile, confirm.model);
                }}
              >
                {t(confirm.kind === "hand" ? "sessionMenu.handOverRun" : "sessionMenu.rerunRun")}
                <Shortcut k="y" />
              </ContextMenu.Item>
              <ContextMenu.Item
                className={MENU_ITEM}
                onSelect={(e) => {
                  e.preventDefault();
                  setView(confirm.back);
                }}
              >
                {t("sessionMenu.cancel")}
                <Shortcut k="esc" />
              </ContextMenu.Item>
            </>
          ) : view === "export" ? (
            <>
              <ContextMenu.Label className="max-w-64 px-2 pt-1 pb-1.5 text-xs leading-relaxed text-muted-foreground">
                {t("sessionMenu.exportTitle", { title: record.title })}
              </ContextMenu.Label>
              <ContextMenu.Item
                data-key="x"
                className={MENU_ITEM}
                disabled={exporting !== null}
                onSelect={(e) => {
                  e.preventDefault();
                  exportMarkdown(false);
                }}
              >
                <Download className="size-3.5 text-muted-foreground" aria-hidden />
                {exporting === "without" ? t("sessionMenu.exporting") : t("sessionMenu.exportWithoutOutput")}
                <Shortcut k="x" />
              </ContextMenu.Item>
              <ContextMenu.Item
                data-key="o"
                className={MENU_ITEM}
                disabled={exporting !== null}
                onSelect={(e) => {
                  e.preventDefault();
                  exportMarkdown(true);
                }}
              >
                <Download className="size-3.5 text-muted-foreground" aria-hidden />
                {exporting === "with" ? t("sessionMenu.exporting") : t("sessionMenu.exportWithOutput")}
                <Shortcut k="o" />
              </ContextMenu.Item>
              <ContextMenu.Item
                className={MENU_ITEM}
                disabled={exporting !== null}
                onSelect={(e) => {
                  e.preventDefault();
                  setError(null);
                  setView("main");
                }}
              >
                {t("sessionMenu.cancel")}
                <Shortcut k="esc" />
              </ContextMenu.Item>
            </>
          ) : null}
          {error && <p className="max-w-64 px-2 py-1 text-xs whitespace-pre-wrap text-error">{error}</p>}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
