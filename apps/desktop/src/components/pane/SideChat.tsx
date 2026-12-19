// The side chat: a read-only fork of the session beside it, for questions that should not enter the main conversation.
// It opens as a column at the pane's right edge

import { ActionTip } from "../ActionTip";
import { useVisible } from "@/lib/visibility";
import { MessageCircleQuestionMark, Quote, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import { quoteBlock } from "@/lib/quote";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { panelModeOf, useStore } from "@/state/store";
import { Composer } from "./Composer";
import { PermissionCard } from "./PermissionCard";
import { QuestionForms } from "./QuestionForms";
import { ColumnResizer } from "./columnLayout";
import { SIDE_MIN, useSideColumnWidth } from "./sideColumn";
import { Transcript } from "./Transcript";
import { Spinner } from "../icons";

/** "Forked n min ago", refreshed every half minute */
function useAge(since: number) {
  const [now, setNow] = useState(() => Date.now());
  const visible = useVisible();
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [visible]);
  return Math.max(0, Math.floor((now - since) / 60_000));
}

export function SideChatButton({ mainId, showLabel = false }: { mainId: string; showLabel?: boolean }) {
  const t = useT();
  const legacy = useStore((s) => panelModeOf(s.settings) === "legacy");
  const open = useStore((s) => (panelModeOf(s.settings) === "legacy" ? !!s.sideChats[mainId] : s.sidePanels[mainId]?.tab === "sideChat"));
  const openSidePanel = useStore((s) => s.openSidePanel);
  const openSideChat = useStore((s) => s.openSideChat);
  const insert = useStore((s) => s.insertIntoComposer);
  const sideId = useStore((s) => s.sideChats[mainId]?.id);
  const button = (
    <button
      type="button"
      aria-label={t("side.open")}
      aria-pressed={open}
      onClick={() => (open && sideId ? insert(sideId, "") : legacy ? void openSideChat(mainId) : openSidePanel(mainId, { tab: "sideChat" }))}
      className={cn(
        "flex h-6 items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
        showLabel ? "w-full gap-2 px-1.5 text-xs" : "w-6 justify-center",
        open && "bg-accent text-foreground",
      )}
    >
      <MessageCircleQuestionMark className="size-3.5" aria-hidden />
      {showLabel && t("side.open")}
    </button>
  );
  return showLabel ? (
    button
  ) : (
    <ActionTip label={t("side.open")} action="sideChat">
      {button}
    </ActionTip>
  );
}

export function SideChatColumn({ mainId, pane }: { mainId: string; pane: React.RefObject<HTMLElement | null> }) {
  const side = useStore((s) => s.sideChats[mainId]);
  const [width, setWidth, resetWidth] = useSideColumnWidth(pane, "plyfold.sideChatWidth");
  if (!side) return null;
  return (
    <div style={{ width }} data-drop-scope className="relative flex shrink-0 flex-col border-l">
      <ColumnResizer edge="left" width={width} min={SIDE_MIN} onChange={setWidth} onReset={resetWidth} />
      <div className="flex min-h-0 grow flex-col overflow-hidden">
        <SideChatBody mainId={mainId} />
      </div>
    </div>
  );
}

export function SideChatBody({ mainId, embedded = false }: { mainId: string; embedded?: boolean }) {
  const t = useT();
  const side = useStore((s) => s.sideChats[mainId]);
  const view = useStore((s) => (side?.id ? s.sessions[side.id] : undefined));
  const queue = useStore((s) => (side?.id ? s.queues[side.id] : undefined));
  const quote = useStore((s) => (side?.id ? s.sideQuotes[side.id] : undefined));
  const approvalMode = useStore((s) => (side?.id ? (s.approvalModes[side.id] ?? "ask") : "ask"));
  const {
    openSideChat,
    closeSideChat,
    refreshSideChat,
    submitPrompt,
    cancel,
    respondPermission,
    setCategory,
    setApprovalMode,
    insertIntoComposer,
    setSideQuote,
    unqueue,
    sendQueuedNow,
  } = useStore.getState();
  const age = useAge(side?.openedAt ?? Date.now());
  const focused = useRef<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  // Cancel takes focus once when the confirmation opens (a stable callback, so a re-render does not take it back)
  const focusOnMount = useCallback((b: HTMLButtonElement | null) => b?.focus({ preventScroll: true }), []);
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    if (embedded && !side) void openSideChat(mainId);
  }, [embedded, side, mainId, openSideChat]);

  // Put the cursor in the side chat's input once it is ready
  useEffect(() => {
    if (side?.id && focused.current !== side.id) {
      focused.current = side.id;
      insertIntoComposer(side.id, "");
    }
  }, [side?.id, insertIntoComposer]);

  if (!side) {
    if (!embedded) return null;
    return (
      <p className="m-auto flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3.5" aria-hidden />
        {t("side.starting")}
      </p>
    );
  }
  const r = view?.record;
  const asked = !!view?.transcript.items.some((i) => i.kind === "user");
  return (
    <>
      {embedded ? (
        <div className="flex h-8 shrink-0 items-center gap-2 border-b pr-1.5 pl-3">
          <span className="truncate text-xs text-muted-foreground">{age === 0 ? t("side.forkedNow") : t("side.forkedAgo", { n: age })}</span>
          <span className="grow" />
          <button
            type="button"
            aria-label={t("side.clear")}
            title={t("side.clear")}
            disabled={!side.id || clearing}
            onClick={() => setConfirmClear(true)}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <Trash2 className="size-3.5" aria-hidden />
          </button>
        </div>
      ) : (
        <div className="flex h-9 shrink-0 items-center gap-2 border-b pr-1.5 pl-3">
          <MessageCircleQuestionMark className="size-3.5 text-muted-foreground" aria-hidden />
          <span className="font-medium">{t("side.title")}</span>
          <span className="truncate text-xs text-muted-foreground">{age === 0 ? t("side.forkedNow") : t("side.forkedAgo", { n: age })}</span>
          <span className="grow" />
          <button
            type="button"
            aria-label={t("side.clear")}
            title={t("side.clear")}
            disabled={!side.id || clearing}
            onClick={() => setConfirmClear(true)}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <Trash2 className="size-3.5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label={t("side.close")}
            title={t("side.close")}
            disabled={clearing}
            onClick={() => void closeSideChat(mainId)}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      )}

      {confirmClear && (
        // A small card under the header: what happens, then Cancel (focused) and the destructive action on the right
        <div
          role="alertdialog"
          aria-label={t("side.clearConfirm")}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !clearing) {
              e.stopPropagation();
              setConfirmClear(false);
            }
          }}
          className="m-2 flex shrink-0 flex-col gap-2.5 rounded-[10px] border bg-card p-3 text-xs"
        >
          <div className="flex items-start gap-2">
            <Trash2 className="mt-0.5 size-3.5 shrink-0 text-error" aria-hidden />
            <div className="flex min-w-0 flex-col gap-1">
              <span className="font-medium text-foreground">{t("side.clearConfirm")}</span>
              <span className="text-muted-foreground">{t("side.clearConfirmDetail")}</span>
            </div>
          </div>
          <div className="flex items-center justify-end gap-1.5">
            <Button ref={focusOnMount} size="sm" variant="outline" disabled={clearing} onClick={() => setConfirmClear(false)} className="h-7 px-2.5">
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={clearing}
              onClick={() => {
                setClearing(true);
                void refreshSideChat(mainId).finally(() => {
                  setClearing(false);
                  setConfirmClear(false);
                });
              }}
              className="h-7 gap-1.5 border-error/40 px-2.5 text-error hover:bg-error/10 hover:text-error"
            >
              {clearing ? <Spinner className="size-3.5" aria-hidden /> : <Trash2 className="size-3.5" aria-hidden />}
              {t("side.clear")}
            </Button>
          </div>
        </div>
      )}
      {side.error ? (
        <p className="m-3 text-xs whitespace-pre-wrap text-error">{side.error}</p>
      ) : !view || !r ? (
        <p className="m-auto flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" aria-hidden />
          {t("side.starting")}
        </p>
      ) : (
        <>
          {!asked && <p className="mx-3 mt-3 text-xs leading-relaxed text-muted-foreground">{t("side.hint")}</p>}
          <Transcript
            items={view.transcript.items}
            info={view.info}
            streaming={r.status === "working"}
            busy={view.transcript.inTurn}
            compact
            commands={view.info?.commands ?? []}
            base={r.worktree_path ?? r.repo_path ?? undefined}
            sessionId={r.id}
            onQuote={{ label: t("side.quote"), run: (text) => insertIntoComposer(mainId, text) }}
          />
          <div className="px-3">
            {view.permissions.slice(0, 1).map((permission) => (
              <PermissionCard
                key={permission.permissionId}
                permission={permission}
                agent={r.agent}
                onRespond={(o) => void respondPermission(r.id, permission.permissionId, o)}
              />
            ))}
            <QuestionForms session={r.id} forms={view.forms} />
          </div>
          {/* Marked as a composer notice so the transcript does not reach under it (index.css lets the transcript run 24px
              under the composer's controls when nothing sits between them); otherwise it covers the card and takes its
              clicks, and the remove button did nothing */}
          {quote && (
            <div data-composer-notice className="mx-3 mb-1 flex shrink-0 items-start gap-2 rounded-md bg-muted px-2.5 py-1.5">
              <Quote className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <p className="m-0 line-clamp-3 min-w-0 grow text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap text-muted-foreground">{quote}</p>
              <button
                type="button"
                aria-label={t("side.removeQuote")}
                title={t("side.removeQuote")}
                onClick={() => setSideQuote(r.id, null)}
                className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="size-3" aria-hidden />
              </button>
            </div>
          )}
          <Composer
            scope={r.id}
            agent={r.agent}
            info={view.info}
            disabled={r.status === "starting"}
            busy={view.transcript.inTurn}
            placeholder={view.permissions.length ? t("pane.placeholderPermission") : view.forms.length ? t("pane.placeholderQuestion") : t("side.placeholder")}
            // Mid-turn, a question waits in the queue like in the main pane
            onSend={(text, attachments) => {
              // The quote goes with this question only
              const q = useStore.getState().sideQuotes[r.id];
              if (q) setSideQuote(r.id, null);
              return submitPrompt(r.id, q ? quoteBlock(q) + text : text, attachments);
            }}
            queue={queue ?? []}
            onUnqueue={(k) => unqueue(r.id, k)}
            onSendQueued={(key) => sendQueuedNow(r.id, key)}
            onStop={() => void cancel(r.id)}
            root={r.worktree_path ?? r.repo_path}
            commands={view.info?.commands ?? []}
            noPickers
            noAttachments
            approvalMode={approvalMode}
            approvalHint={approvalMode === "auto" ? t("composer.approvalSideAutoHint") : t("composer.approvalSideAskHint")}
            onApprovalMode={(mode) => void setApprovalMode(r.id, mode)}
            onSet={(c, v) => void setCategory(r.id, c, v)}
          />
        </>
      )}
    </>
  );
}
