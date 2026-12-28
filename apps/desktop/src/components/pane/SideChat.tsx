// The side chat: a read-only fork of the session beside it, for questions that should not enter the main conversation.
// It opens as a column at the pane's right edge

import { useHeldSelector, useVisible } from "@/lib/visibility";
import { MessageCircleQuestionMark, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import type { Attached } from "@/lib/attachments";
import type { ApprovalMode, Category } from "@/lib/types";
import { useStore } from "@/state/store";
import { Composer } from "./Composer";
import { PermissionCard } from "./PermissionCard";
import { QuestionForms } from "./QuestionForms";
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

const EMPTY: never[] = [];

export function SideChatBody({ mainId, embedded = false }: { mainId: string; embedded?: boolean }) {
  const t = useT();
  const side = useStore((s) => s.sideChats[mainId]);
  const sideId = side?.id ?? "";
  const view = useStore(useHeldSelector((s) => (sideId ? s.sessions[sideId] : undefined)));
  const queue = useStore((s) => (sideId ? s.queues[sideId] : undefined));
  const approvalMode = useStore((s) => (sideId ? (s.approvalModes[sideId] ?? "ask") : "ask"));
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
    replyTo,
    unqueue,
    sendQueuedNow,
  } = useStore.getState();
  const onSend = useCallback((text: string, attachments: Attached[]) => submitPrompt(sideId, text, attachments), [sideId, submitPrompt]);
  const onStop = useCallback(() => void cancel(sideId), [sideId, cancel]);
  const onUnqueue = useCallback((k: string) => unqueue(sideId, k), [sideId, unqueue]);
  const onSendQueued = useCallback((key: string) => sendQueuedNow(sideId, key), [sideId, sendQueuedNow]);
  const onApprovalMode = useCallback((mode: ApprovalMode) => void setApprovalMode(sideId, mode), [sideId, setApprovalMode]);
  const onSet = useCallback((c: Category, v: string) => void setCategory(sideId, c, v), [sideId, setCategory]);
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
            commands={view.info?.commands ?? EMPTY}
            base={r.worktree_path ?? r.repo_path ?? undefined}
            sessionId={r.id}
            onReply={(text) => replyTo(r.id, text)}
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
          <Composer
            scope={r.id}
            agent={r.agent}
            info={view.info}
            disabled={r.status === "starting"}
            busy={view.transcript.inTurn}
            placeholder={view.permissions.length ? t("pane.placeholderPermission") : view.forms.length ? t("pane.placeholderQuestion") : t("side.placeholder")}
            // Mid-turn, a question waits in the queue like in the main pane
            onSend={onSend}
            queue={queue ?? EMPTY}
            onUnqueue={onUnqueue}
            onSendQueued={onSendQueued}
            onStop={onStop}
            root={r.worktree_path ?? r.repo_path}
            commands={view.info?.commands ?? EMPTY}
            noPickers
            noAttachments
            approvalMode={approvalMode}
            approvalHint={approvalMode === "auto" ? t("composer.approvalSideAutoHint") : t("composer.approvalSideAskHint")}
            onApprovalMode={onApprovalMode}
            onSet={onSet}
          />
        </>
      )}
    </>
  );
}
