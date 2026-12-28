// The repository's declared setup (.plyfold.yaml) above the composer: the commands waiting to be allowed, the one
// running, or the one that failed with a way to run them again. Finished and skipped setups leave only their notice in
// the transcript
import { useCallback, useEffect, useState } from "react";
import { ChevronRight, CircleX, RotateCcw, TerminalSquare, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { cn } from "@/lib/utils";
import { dismissSetup, setSetupProgress, useSetups } from "@/state/setups";
import { Spinner } from "../icons";

export function SetupBar({ sessionId }: { sessionId: string }) {
  const t = useT();
  const progress = useSetups((s) => s[sessionId]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showOutput, setShowOutput] = useState(false);
  const focusAllow = useCallback((button: HTMLButtonElement | null) => button?.focus({ preventScroll: true }), []);

  // A window opened (or reloaded) while a setup waits or runs learns where it stands
  useEffect(() => {
    if (!inTauri || useSetups.getState()[sessionId]) return;
    let alive = true;
    void api.setupProgress(sessionId).then(
      (p) => {
        if (alive && p && !useSetups.getState()[sessionId]) setSetupProgress(sessionId, p);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [sessionId]);

  if (!progress || progress.state === "done" || progress.state === "skipped") return null;
  const total = progress.commands.length;

  const run = (action: Promise<void>) => {
    setBusy(true);
    setError(null);
    action.catch((e: unknown) => setError(String(e))).finally(() => setBusy(false));
  };

  if (progress.state === "asking") {
    const { pull } = progress;
    const title = pull ? t("pane.setupPullTitle", { number: pull }) : t("pane.setupAskTitle");
    return (
      <div className="w-full" role="alertdialog" aria-label={title}>
        <div className="flex flex-col gap-2.5 nested-surface-3 border border-permission/35 bg-card/80 shadow-[0_8px_24px_var(--shadow-color),inset_0_1px_0_rgba(255,255,255,.06)] backdrop-blur-xl backdrop-saturate-150">
          <div className="flex max-h-[min(16rem,35dvh)] min-w-0 flex-col gap-2 overflow-y-auto overscroll-contain">
            <div className="flex shrink-0 items-start gap-2">
              <TerminalSquare className="mt-0.5 size-4 shrink-0 text-permission" aria-hidden />
              <span className="min-w-0 font-medium">{title}</span>
            </div>
            <p className="m-0 text-xs text-muted-foreground">{t(pull ? "pane.setupPull" : "pane.setupAsk")}</p>
            <ol className="m-0 flex shrink-0 list-none flex-col gap-1 rounded-lg bg-background px-2.5 py-1.5 p-0" aria-label={t("pane.setupCommands")}>
              {progress.commands.map((command, i) => (
                <li key={i} className="font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">
                  {command}
                </li>
              ))}
            </ol>
            {error && <p className="m-0 text-xs wrap-anywhere text-error">{error}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" ref={focusAllow} disabled={busy} onClick={() => run(api.answerSetup(sessionId, true))} className="h-7 px-2.5">
              {t(pull ? "pane.setupPullAllow" : "pane.setupAllow")}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => run(api.answerSetup(sessionId, false))} className="h-7 px-2.5">
              {t("pane.setupSkip")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (progress.state === "running") {
    return (
      <div className="flex items-center gap-2 rounded-[10px] border px-3 py-2 text-xs text-muted-foreground" role="status">
        <Spinner className="size-3.5 shrink-0 text-working" aria-hidden />
        <span className="shrink-0 tabular">{t("pane.setupRunning", { step: progress.current + 1, total })}</span>
        <span className="min-w-0 truncate font-mono" title={progress.commands[progress.current]}>
          {progress.commands[progress.current]}
        </span>
      </div>
    );
  }

  const output = progress.output.trim();
  return (
    <div className="flex flex-col gap-1.5 rounded-[10px] border px-3 py-2 text-xs" role="alert">
      <div className="flex items-center gap-2">
        <CircleX className="size-3.5 shrink-0 text-error" aria-hidden />
        <span className="shrink-0 tabular">
          {progress.timed_out ? t("pane.setupTimedOut", { step: progress.failed + 1, total }) : t("pane.setupFailed", { step: progress.failed + 1, total })}
        </span>
        <span className="min-w-0 grow truncate font-mono text-muted-foreground" title={progress.commands[progress.failed]}>
          {progress.commands[progress.failed]}
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() => run(api.rerunSetup(sessionId))}
          className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <RotateCcw className="size-3" aria-hidden />
          {t("pane.setupRerun")}
        </button>
        <button
          type="button"
          aria-label={t("pane.setupDismiss")}
          title={t("pane.setupDismiss")}
          onClick={() => dismissSetup(sessionId)}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
      {output && (
        <button
          type="button"
          aria-expanded={showOutput}
          onClick={() => setShowOutput((v) => !v)}
          className="flex w-fit items-center gap-1 rounded-md px-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ChevronRight className={cn("size-3.5 transition-transform motion-reduce:transition-none", showOutput && "rotate-90")} aria-hidden />
          {t("pane.setupOutput")}
        </button>
      )}
      {showOutput && output && (
        <pre className="m-0 max-h-48 overflow-auto rounded-lg bg-background px-2.5 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap">{output}</pre>
      )}
      {error && <p className="m-0 wrap-anywhere text-error">{error}</p>}
    </div>
  );
}
