import { RotateCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n";
import { installOnNextLaunch, restartForUpdate, showUpdatePrompt, updatePromptIsOpen, useUpdate } from "@/state/update";
import { Spinner } from "./icons";

export function UpdateRestartDialog() {
  const t = useT();
  const state = useUpdate((s) => s.state);
  if (state.kind !== "downloaded" && state.kind !== "installing") return null;
  const installing = state.kind === "installing";
  const nextLaunch = state.kind === "downloaded" && !!state.nextLaunch;
  return (
    <Dialog open={updatePromptIsOpen(state)} onOpenChange={showUpdatePrompt}>
      <DialogContent
        showCloseButton={false}
        className="sm:max-w-md"
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!installing) showUpdatePrompt(false);
        }}
      >
        <DialogHeader className="text-left">
          <DialogTitle className="text-base">{t("settings.updateRestartTitle")}</DialogTitle>
          <DialogDescription className="text-xs">
            {t(nextLaunch ? "settings.updateRestartDetailNextLaunch" : "settings.updateRestartDetail", { version: state.version })}
          </DialogDescription>
        </DialogHeader>
        {state.kind === "downloaded" && state.error && (
          <p role="alert" className="text-xs wrap-anywhere text-error">
            {t("settings.updateApplyError", { error: state.error })}
          </p>
        )}
        <DialogFooter>
          <Button type="button" size="sm" variant={nextLaunch ? "outline" : "ghost"} disabled={installing} onClick={() => showUpdatePrompt(false)}>
            {t("settings.updateLater")}
          </Button>
          {installing ? (
            <span role="status" tabIndex={0} className="flex h-8 items-center gap-1.5 px-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              {t("settings.updateInstalling")}
            </span>
          ) : (
            <>
              {!nextLaunch && (
                <Button type="button" size="sm" variant="outline" onClick={() => void installOnNextLaunch()}>
                  {t("settings.updateNextLaunch")}
                </Button>
              )}
              <Button type="button" size="sm" onClick={() => void restartForUpdate()}>
                <RotateCw className="size-3.5" aria-hidden />
                {t("settings.updateRestart")}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
