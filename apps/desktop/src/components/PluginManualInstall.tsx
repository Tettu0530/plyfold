// Installing a plugin by hand: drop its `.plyfold-plugin` file or choose it. What it adds is shown next, before anything
// is installed (PluginInstallDialog)
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FileUp, FolderOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { addDropTarget } from "@/lib/drop";
import { cn } from "@/lib/utils";
import { openPackages, usePluginPackage } from "@/state/pluginPackage";

export function PluginManualInstall({ onClose }: { onClose: () => void }) {
  const t = useT();
  const zone = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A package was taken (dropped anywhere on the window, chosen, or opened from the OS): the next dialog shows it
  const taken = usePluginPackage((s) => s.busy || !!s.preview || !!s.failed);
  useEffect(() => {
    if (taken) onClose();
  }, [taken, onClose]);
  // Packages go to the installer wherever they land; what arrives here is something else
  useEffect(() => addDropTarget({ el: () => zone.current, onOver: setOver, onDrop: () => setError(t("settings.pluginsNotPackage")) }), [t]);
  const choose = async () => {
    setError(null);
    const picked = await openDialog({ multiple: false, filters: [{ name: t("settings.pluginPackageFilter"), extensions: ["plyfold-plugin"] }] }).catch(
      () => null,
    );
    if (typeof picked === "string") openPackages([picked]);
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader className="text-left">
          <DialogTitle className="text-base">{t("settings.pluginsManual")}</DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">{t("settings.pluginsManualHint")}</DialogDescription>
        </DialogHeader>
        <div
          ref={zone}
          data-plugin-drop
          className={cn(
            "flex flex-col items-center gap-3 rounded-[10px] border border-dashed border-input px-4 py-8 text-center transition-colors",
            over && "border-foreground bg-accent",
          )}
        >
          <FileUp className="size-6 text-muted-foreground" strokeWidth={1.5} aria-hidden />
          <p className="m-0 text-xs text-muted-foreground">{t("settings.pluginsManualDrop")}</p>
          <Button type="button" size="sm" onClick={() => void choose()} autoFocus>
            {t("settings.pluginsChooseFile")}
          </Button>
        </div>
        {error && (
          <p role="alert" className="m-0 text-xs whitespace-pre-wrap text-error">
            {error}
          </p>
        )}
        <div className="flex items-center gap-3">
          <p className="m-0 grow text-xs leading-relaxed text-muted-foreground">{t("settings.pluginsManualFolder")}</p>
          <button
            type="button"
            onClick={() => void api.openPluginsFolder().catch((e) => setError(String(e)))}
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs hover:bg-accent"
          >
            <FolderOpen className="size-3.5" aria-hidden />
            {t("settings.pluginsOpenFolder")}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
