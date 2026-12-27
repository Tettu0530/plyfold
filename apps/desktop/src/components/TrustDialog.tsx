// Before a repository that brings programs for git to run is used: what it would run, to trust or not
import { ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n";
import { computerOf } from "@/lib/computerMark";
import type { OwnProgram } from "@/lib/types";
import { declineShown, trustShown, useRepoTrust } from "@/state/repoTrust";
import { useLinks } from "@/state/store/links";
import { Spinner } from "./icons";

const SHOWN = 160;

/** The repository's own text on one line: without characters that would hide or reorder it, and shortened */
export function plainLine(text: string): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  const chars = [...line];
  return chars.length > SHOWN ? `${chars.slice(0, SHOWN).join("")}…` : line;
}

function Program({ program }: { program: OwnProgram }) {
  const t = useT();
  const [name, detail] = program.kind === "hook" ? [program.name, t("draft.trustHook")] : [program.key, plainLine(program.value)];
  return (
    <li className="flex flex-col gap-0.5">
      <span className="font-mono wrap-anywhere">{plainLine(name)}</span>
      <span className={program.kind === "hook" ? "text-muted-foreground" : "font-mono wrap-anywhere text-muted-foreground"}>{detail}</span>
    </li>
  );
}

export function TrustDialog() {
  const t = useT();
  const question = useRepoTrust((s) => s.questions[0]);
  const busy = useRepoTrust((s) => s.busy);
  const error = useRepoTrust((s) => s.error);
  const pc = question ? computerOf(question.folder) : null;
  const computer = useLinks((l) => (pc ? l.computers.find((c) => c.id === pc)?.name : undefined));
  if (!question) return null;
  const { path, programs, unreadable } = question.repo;
  const on = computer ?? t("draft.trustHere");
  return (
    <Dialog open onOpenChange={(open) => !open && declineShown()}>
      {/* Above the popover the folder was picked in (z-58) */}
      <DialogContent className="z-[60] sm:max-w-md" overlayClassName="z-[60]">
        <DialogHeader className="text-left">
          <DialogTitle className="text-base">{t("draft.trustTitle")}</DialogTitle>
          <DialogDescription className="text-xs">{t(unreadable ? "draft.trustUnreadable" : "draft.trustBody", { computer: on })}</DialogDescription>
        </DialogHeader>
        <p className="m-0 font-mono text-xs wrap-anywhere">{path}</p>
        {programs.length > 0 && (
          <ul aria-label={t("draft.trustFound")} className="m-0 flex max-h-60 list-none flex-col gap-2 overflow-y-auto p-0 text-xs">
            {programs.map((program, i) => (
              <Program key={i} program={program} />
            ))}
          </ul>
        )}
        {error && (
          <p role="alert" className="m-0 text-xs wrap-anywhere text-error">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={declineShown}>
            {t("common.cancel")}
          </Button>
          <Button type="button" size="sm" disabled={busy} onClick={() => void trustShown()}>
            {busy ? <Spinner className="size-3.5" /> : <ShieldCheck className="size-3.5" aria-hidden />}
            {t("draft.trust")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
