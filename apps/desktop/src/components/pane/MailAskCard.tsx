// A message the agent wants to send to a session it chose itself, asked like a tool permission: above the composer,
// until the person sends or declines it (Settings → Sessions can let these go without asking)
import { useCallback, useState } from "react";
import { Send } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { useStore } from "@/state/store";
import { Keys } from "../Keys";

export function MailAskCard({ sessionId }: { sessionId: string }) {
  const t = useT();
  const ask = useStore((s) => s.mailAsks[sessionId]?.[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const focusSend = useCallback((button: HTMLButtonElement | null) => button?.focus({ preventScroll: true }), []);
  if (!ask) return null;

  const act = (allow: boolean) => {
    setBusy(true);
    setError(null);
    api
      .answerMailAsk(sessionId, ask.id, allow)
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="w-full" role="alertdialog" aria-label={t("pane.mailAskTitle", { title: ask.to.title })}>
      <div className="flex flex-col gap-2.5 nested-surface-3 border border-permission/35 bg-card/80 shadow-[0_8px_24px_rgba(0,0,0,.45),inset_0_1px_0_rgba(255,255,255,.06)] backdrop-blur-xl backdrop-saturate-150">
        <div className="flex max-h-[min(16rem,35dvh)] min-w-0 flex-col gap-2 overflow-y-auto overscroll-contain">
          <div className="flex shrink-0 items-start gap-2">
            <Send className="mt-0.5 size-4 shrink-0 text-permission" aria-hidden />
            <span className="min-w-0 font-medium wrap-anywhere">{t("pane.mailAskTitle", { title: ask.to.title })}</span>
          </div>
          <p className="m-0 shrink-0 text-xs whitespace-pre-wrap text-muted-foreground wrap-anywhere">{ask.text}</p>
          {error && <p className="m-0 text-xs wrap-anywhere text-error">{error}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" ref={focusSend} disabled={busy} onClick={() => act(true)} className="h-7 gap-1.5 px-2.5">
            {t("pane.mailAskSend")}
            <Keys keys={["enter"]} onPrimary />
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act(false)} className="h-7 px-2.5">
            {t("pane.mailAskDecline")}
          </Button>
        </div>
      </div>
    </div>
  );
}
