// Plugins screen, opened from the rail
import { ChevronLeft } from "lucide-react";
import { useEffect } from "react";

import { useT } from "@/i18n";
import { useStore } from "@/state/store";
import { Keys } from "./Keys";
import { PluginSettings } from "./PluginSettings";

export function PluginsView() {
  const t = useT();
  const close = useStore((s) => s.closePlugins);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  return (
    <div data-plugins-view role="dialog" aria-label={t("settings.sectionPlugins")} className="absolute inset-0 z-40 flex flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b pr-3 pl-2">
        <button
          type="button"
          onClick={close}
          className="flex h-7 items-center gap-1 rounded-lg pr-2 pl-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ChevronLeft className="size-4" aria-hidden />
          {t("settings.back")}
          <Keys keys={["esc"]} />
        </button>
        <span className="text-muted-foreground">/</span>
        <span className="font-medium">{t("settings.sectionPlugins")}</span>
      </div>
      <div className="min-h-0 grow overflow-y-auto">
        <div className="mx-auto max-w-[720px] px-6 py-8">
          <PluginSettings />
        </div>
      </div>
    </div>
  );
}
