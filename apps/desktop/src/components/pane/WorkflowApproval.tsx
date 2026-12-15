// A Superweave run waiting to be allowed, asked like a tool permission: above the composer, until the person allows or
// declines it. The transcript card shows the same request
import { useCallback, useState } from "react";
import { ChevronRight, Network } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { Keys } from "../Keys";
import { newestPending, openWorkflowPanel } from "./WorkflowCard";

export function WorkflowApproval({ sessionId }: { sessionId: string }) {
  const t = useT();
  const id = useStore((s) => newestPending(Object.values(s.workflows), sessionId));
  const workflow = useStore((s) => (id ? s.workflows[id] : undefined));
  const [showScript, setShowScript] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const focusAllow = useCallback((button: HTMLButtonElement | null) => button?.focus({ preventScroll: true }), []);
  if (!workflow) return null;

  const act = (allow: boolean) => {
    setBusy(true);
    setError(null);
    (allow ? api.approveWorkflow(workflow.id).then(() => openWorkflowPanel(sessionId, workflow.id)) : api.denyWorkflow(workflow.id))
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="mx-auto w-full max-w-lg" role="alertdialog" aria-label={t("subagent.wfRequested")}>
      <div className="flex flex-col gap-2.5 nested-surface-3 border border-permission/35 bg-card/80 shadow-[0_8px_24px_rgba(0,0,0,.45),inset_0_1px_0_rgba(255,255,255,.06)] backdrop-blur-xl backdrop-saturate-150">
        <div className="flex max-h-[min(16rem,35dvh)] min-w-0 flex-col gap-2 overflow-y-auto overscroll-contain">
          <div className="flex shrink-0 items-start gap-2">
            <Network className="mt-0.5 size-4 shrink-0 text-permission" aria-hidden />
            <span className="min-w-0 font-medium wrap-anywhere">{t("subagent.wfAskTitle", { title: workflow.title })}</span>
          </div>
          <p className="m-0 text-xs text-muted-foreground">{t("subagent.wfAsk")}</p>
          <span className="font-mono text-xs text-muted-foreground tabular">{t("subagent.wfConcurrency", { count: workflow.concurrency })}</span>
          <button
            type="button"
            aria-expanded={showScript}
            onClick={() => setShowScript((v) => !v)}
            className="flex w-fit items-center gap-1 rounded-md px-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ChevronRight className={cn("size-3.5 transition-transform motion-reduce:transition-none", showScript && "rotate-90")} aria-hidden />
            {t("subagent.wfScript")}
          </button>
          {showScript && (
            <pre className="m-0 shrink-0 rounded-lg bg-background px-2.5 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap">
              {workflow.script || "—"}
            </pre>
          )}
          {error && <p className="m-0 text-xs wrap-anywhere text-error">{error}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" ref={focusAllow} disabled={busy} onClick={() => act(true)} className="h-7 gap-1.5 px-2.5">
            {t("subagent.wfAllow")}
            <Keys keys={["enter"]} onPrimary />
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act(false)} className="h-7 px-2.5">
            {t("subagent.wfDeny")}
          </Button>
        </div>
      </div>
    </div>
  );
}
