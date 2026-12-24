// The official plugins that are not installed yet, from the plyfold-plugins repository. Adding one downloads its package
// and shows what it adds before anything is installed
import { ExternalLink, PackagePlus, Puzzle } from "lucide-react";

import { useT } from "@/i18n";
import type { PluginInfo, RegistryPlugin } from "@/lib/types";
import { openRegistryPlugin, usePluginPackage } from "@/state/pluginPackage";
import { Spinner } from "./icons";
import { openLink } from "./pane/Markdown";

/** `plugins`: null while the list is read */
export function PluginRegistry({ plugins, installed, error }: { plugins: RegistryPlugin[] | null; installed: PluginInfo[]; error: string | null }) {
  const t = useT();
  const downloading = usePluginPackage((s) => s.downloading);
  const own = new Set(installed.filter((p) => p.scope === "user").map((p) => p.id));
  const shown = (plugins ?? []).filter((p) => !own.has(p.id));
  return (
    <section aria-label={t("settings.pluginRegistry")} className="flex flex-col gap-3">
      <h2 className="m-0 text-[13px] font-medium">{t("settings.pluginRegistry")}</h2>
      {error ? (
        <p role="alert" className="m-0 text-xs whitespace-pre-wrap text-error">
          {error}
        </p>
      ) : !plugins ? (
        <p className="m-0 flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" aria-hidden />
          {t("profiles.registryLoading")}
        </p>
      ) : shown.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">{t("settings.pluginRegistryAllAdded")}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-border rounded-[10px] border border-border p-0">
          {shown.map((p) => (
            <li key={p.id} className="flex items-center gap-3 px-3 py-2.5">
              <Puzzle className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground" aria-hidden />
              <div className="flex min-w-0 grow flex-col gap-0.5">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate text-[13px]">{p.name}</span>
                  <span className="shrink-0 font-mono text-xs text-muted-foreground tabular">{p.version}</span>
                </div>
                {p.description && <p className="m-0 text-xs leading-relaxed text-muted-foreground">{p.description}</p>}
              </div>
              <button
                type="button"
                aria-label={t("settings.pluginSource", { name: p.name })}
                title={t("settings.pluginSource", { name: p.name })}
                onClick={() => openLink(p.source_url)}
                className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <ExternalLink className="size-3.5" aria-hidden />
              </button>
              {p.needs_newer ? (
                <span className="shrink-0 text-xs text-muted-foreground">{t("settings.pluginNeedsNewer")}</span>
              ) : (
                <button
                  type="button"
                  disabled={downloading !== null}
                  onClick={() => openRegistryPlugin(p.id, p.name)}
                  className="flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs hover:bg-accent disabled:opacity-50"
                >
                  {downloading === p.id ? <Spinner className="size-3.5" aria-hidden /> : <PackagePlus className="size-3.5" aria-hidden />}
                  {t("settings.pluginInstall")}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
