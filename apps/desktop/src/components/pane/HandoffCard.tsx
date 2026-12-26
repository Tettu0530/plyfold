import { NotebookPen } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useT } from "@/i18n";
import { useStore } from "@/state/store";
import { Spinner } from "../icons";

/** The note the agent wrote to carry over a context reset, checked and edited before the reset is made */
export function HandoffCard({ sessionId }: { sessionId: string }) {
  const t = useT();
  const note = useStore((s) => s.handoffs[sessionId]);
  const resetContext = useStore((s) => s.resetContext);
  const dropHandoff = useStore((s) => s.dropHandoff);
  const cancel = useStore((s) => s.cancel);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setText(note ?? ""), [note]);
  if (note === undefined) return null;
  if (note === null) {
    return (
      <div className="flex items-center gap-2 nested-surface-3 border bg-card text-xs" role="status">
        <Spinner className="size-3.5 shrink-0 text-working" />
        <span className="grow">{t("pane.handoffWriting")}</span>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2"
          onClick={() => {
            dropHandoff(sessionId);
            void cancel(sessionId);
          }}
        >
          {t("pane.handoffCancel")}
        </Button>
      </div>
    );
  }
  const reset = () => {
    setBusy(true);
    setError(null);
    resetContext(sessionId, text)
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <section aria-label={t("pane.handoffTitle")} className="flex flex-col gap-2.5 nested-surface-3 border bg-card">
      <div className="flex items-start gap-2">
        <NotebookPen className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium">{t("pane.handoffTitle")}</span>
          <span className="text-xs text-muted-foreground">{t("pane.handoffHint")}</span>
        </div>
      </div>
      <Textarea
        aria-label={t("pane.handoffTitle")}
        value={text}
        disabled={busy}
        onChange={(e) => setText(e.target.value)}
        className="max-h-[min(20rem,35dvh)] min-h-32 overflow-y-auto text-[13px] leading-relaxed"
      />
      {error && (
        <p role="alert" className="m-0 text-xs text-error">
          {error}
        </p>
      )}
      <div className="flex items-center gap-1.5">
        <Button size="sm" className="h-7 px-2.5" disabled={busy || !text.trim()} onClick={reset}>
          {busy ? t("pane.handoffResetting") : t("pane.handoffReset")}
        </Button>
        <Button size="sm" variant="outline" className="h-7 px-2.5" disabled={busy} onClick={() => dropHandoff(sessionId)}>
          {t("pane.handoffCancel")}
        </Button>
      </div>
    </section>
  );
}
