import { Bot, Shield } from "lucide-react";
import { useCallback } from "react";

import { Button } from "@/components/ui/button";
import type { PendingPermission } from "@/state/transcript";
import { Keys } from "../Keys";
import { useT } from "@/i18n";
import { useKeys } from "@/state/keys";

/** Whether "reject" ends the turn differs by agent (docs/probe-findings.md) */
const REJECT_ENDS_TURN = new Set(["codex"]);

export function PermissionCard({
  permission,
  agent,
  subagent,
  onRespond,
  onStop,
}: {
  permission: PendingPermission;
  agent: string;
  subagent?: { title: string; onOpen: () => void };
  onRespond: (optionId: string | null) => void;
  onStop: () => void;
}) {
  const t = useT();
  const stopKeys = useKeys("stop");
  const once = permission.options.find((o) => o.kind === "allow_once");
  const always = permission.options.find((o) => o.kind === "allow_always");
  const reject = permission.options.find((o) => o.kind.startsWith("reject"));
  const input = permission.toolCall.rawInput as Record<string, unknown> | undefined;
  const rawCommand = input?.command ?? input?.cmd ?? input?.CommandLine;
  const argv = Array.isArray(rawCommand) && rawCommand.every((arg) => typeof arg === "string") ? rawCommand : null;
  const command = typeof rawCommand === "string" ? rawCommand : argv ? JSON.stringify(argv) : "";
  const normalize = (text: string) => text.trim().replace(/\s+/g, " ");
  const repeatsCommand = command && normalize(permission.title) === normalize(argv?.join(" ") ?? command);
  const title = repeatsCommand ? t("permission.defaultTitle") : permission.title || t("permission.defaultTitle");

  const focusAllow = useCallback((button: HTMLButtonElement | null) => button?.focus({ preventScroll: true }), []);

  return (
    <div className="mx-auto w-full max-w-lg" role="alertdialog" aria-label={t("permission.label")}>
      <div className="flex flex-col gap-2.5 nested-surface-3 border border-permission/35 bg-card/80 shadow-[0_8px_24px_rgba(0,0,0,.45),inset_0_1px_0_rgba(255,255,255,.06)] backdrop-blur-xl backdrop-saturate-150">
        <div
          role="region"
          aria-label={t("permission.details")}
          tabIndex={0}
          className="flex max-h-[min(12rem,25dvh)] min-w-0 flex-col gap-2 overflow-y-auto overscroll-contain rounded-md focus-visible:outline focus-visible:outline-ring"
        >
          {subagent && (
            <button
              type="button"
              onClick={subagent.onOpen}
              className="flex w-fit max-w-full items-center gap-1.5 rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Bot className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{t("subagent.fromSubagent", { title: subagent.title })}</span>
            </button>
          )}
          <div className="flex shrink-0 items-start gap-2">
            <Shield className="mt-0.5 size-4 shrink-0 text-permission" aria-hidden />
            <span className="min-w-0 font-medium wrap-anywhere">{title}</span>
          </div>
          {command && (
            <code className="block shrink-0 rounded-lg bg-background px-2.5 py-1.5 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap">
              {command}
            </code>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {once && (
            <Button size="sm" ref={focusAllow} onClick={() => onRespond(once.option_id)} className="h-7 gap-1.5 px-2.5">
              {t("permission.allowOnce")}
              <Keys keys={["enter"]} onPrimary />
            </Button>
          )}
          {always && (
            <Button size="sm" variant="outline" onClick={() => onRespond(always.option_id)} className="h-7 px-2.5">
              {t("permission.allowAlways")}
            </Button>
          )}
          {reject && (
            <Button size="sm" variant="outline" onClick={() => onRespond(reject.option_id)} className="h-7 px-2.5">
              {REJECT_ENDS_TURN.has(agent) ? t("permission.denyAndEndTurn") : t("permission.deny")}
            </Button>
          )}
          <span className="grow" />
          <Button size="sm" variant="ghost" onClick={onStop} className="h-7 gap-1.5 px-2 text-error hover:text-error">
            {t("permission.stop")}
            <Keys keys={stopKeys} />
          </Button>
        </div>
      </div>
    </div>
  );
}
