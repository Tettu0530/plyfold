// Asked before Plyfold quits while sessions are still working: quitting stops their agents mid-turn
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Power } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n";
import { inTauri } from "@/lib/api";
import type { SessionRecord } from "@/lib/types";
import { isBusyStatus, useStore } from "@/state/store";
import { StatusIcon } from "./icons";

/** Sessions a quit would interrupt */
export function workingSessions(records: Record<string, SessionRecord>): SessionRecord[] {
  return Object.values(records)
    .filter((r) => isBusyStatus(r.status) || r.status === "stalled")
    .sort((a, b) => b.updated_at - a.updated_at);
}

const LISTED = 5;

export function QuitConfirm() {
  const t = useT();
  const [working, setWorking] = useState<SessionRecord[] | null>(null);

  useEffect(() => {
    if (!inTauri) return;
    const off = listen<number>("quit-requested", (msg) => {
      void invoke("quit_answered", { request: msg.payload });
      const busy = workingSessions(useStore.getState().records);
      if (busy.length === 0) void invoke("quit_now");
      else setWorking(busy);
    });
    return () => void off.then((f) => f());
  }, []);

  if (!working) return null;
  const more = working.length - LISTED;
  return (
    <Dialog open onOpenChange={(open) => !open && setWorking(null)}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader className="text-left">
          <DialogTitle className="text-base">{t("app.quitTitle")}</DialogTitle>
          <DialogDescription className="text-xs">{t("app.quitDetail", { count: working.length })}</DialogDescription>
        </DialogHeader>
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
          {working.slice(0, LISTED).map((r) => (
            <li key={r.id} className="flex min-w-0 items-center gap-2">
              <StatusIcon status={r.status} chat={r.chat} className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate">{r.title}</span>
            </li>
          ))}
          {more > 0 && <li className="text-muted-foreground">{t("app.quitMore", { count: more })}</li>}
        </ul>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={() => setWorking(null)}>
            {t("app.quitCancel")}
          </Button>
          <Button type="button" size="sm" autoFocus onClick={() => void invoke("quit_now")}>
            <Power className="size-3.5" aria-hidden />
            {t("app.quitConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
