// What a `.plyfold-plugin` adds, before it is installed: its commands, for a provider the hosts it sends requests to,
// and its hooks with what they may do
import { PackagePlus, Puzzle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n";
import type { PluginInfo } from "@/lib/types";
import { dismissPackage, installPackage, usePluginPackage } from "@/state/pluginPackage";
import { Spinner } from "./icons";
import { PluginHooksSummary } from "./PluginHooks";
import { PluginThemeSamples } from "./ThemePicker";

/** The hosts a plugin's providers call */
export function providerHosts(p: PluginInfo): string[] {
  const urls = p.providers.flatMap((pr) => [...Object.values(pr.endpoints), pr.models?.url, pr.usage?.url]);
  const hosts = new Set<string>();
  for (const u of urls) {
    if (!u) continue;
    try {
      hosts.add(new URL(u).host);
    } catch {
      hosts.add(u);
    }
  }
  return [...hosts].sort();
}

export function PluginInstallDialog() {
  const t = useT();
  const preview = usePluginPackage((s) => s.preview);
  const failed = usePluginPackage((s) => s.failed);
  const busy = usePluginPackage((s) => s.busy);
  const open = !!preview || !!failed;
  if (!open) return null;
  const p = preview?.plugin;
  const hosts = p ? providerHosts(p) : [];
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && dismissPackage()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader className="text-left">
          <DialogTitle className="flex items-center gap-2 text-base">
            <Puzzle className="size-4 text-muted-foreground" aria-hidden />
            {p ? t("settings.pluginInstallTitle", { name: p.name }) : t("settings.pluginInstallFailed")}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {p
              ? preview?.installed !== null && preview?.installed !== undefined
                ? t("settings.pluginInstallReplace", { from: preview.installed || "—", to: p.version ?? "—" })
                : t("settings.pluginInstallVersion", { version: p.version ?? "—" })
              : failed?.path.split(/[\\/]/).pop()}
          </DialogDescription>
        </DialogHeader>
        {failed && (
          <p role="alert" className="text-xs wrap-anywhere whitespace-pre-wrap text-error">
            {failed.error}
          </p>
        )}
        {p && (
          <div className="flex flex-col gap-3 text-xs">
            {p.description && <p className="m-0 text-muted-foreground">{p.description}</p>}
            {p.commands.length > 0 && (
              <section className="flex flex-col gap-1">
                <h3 className="m-0 text-xs font-medium">{t("settings.pluginInstallCommands")}</h3>
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                  {p.commands.map((c) => (
                    <li key={c.name} className="flex gap-2">
                      <span className="shrink-0 font-mono">/{c.name}</span>
                      {c.description && <span className="min-w-0 truncate text-muted-foreground">{c.description}</span>}
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {p.providers.length > 0 && (
              <section className="flex flex-col gap-1">
                <h3 className="m-0 text-xs font-medium">{t("settings.pluginInstallProviders")}</h3>
                <p className="m-0">{p.providers.map((pr) => pr.name).join(", ")}</p>
                <p className="m-0 text-muted-foreground">{t("settings.pluginInstallHosts")}</p>
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0 font-mono">
                  {hosts.map((h) => (
                    <li key={h}>{h}</li>
                  ))}
                </ul>
              </section>
            )}
            {(p.themes?.length ?? 0) > 0 && (
              <section className="flex flex-col gap-1.5">
                <h3 className="m-0 text-xs font-medium">{t("settings.pluginThemes")}</h3>
                <PluginThemeSamples plugin={p} />
              </section>
            )}
            <PluginHooksSummary plugin={p} />
          </div>
        )}
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={dismissPackage}>
            {p ? t("common.cancel") : t("common.close")}
          </Button>
          {p && (
            <Button type="button" size="sm" disabled={busy} onClick={() => void installPackage()} autoFocus>
              {busy ? <Spinner className="size-3.5" /> : <PackagePlus className="size-3.5" aria-hidden />}
              {t("settings.pluginInstall")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
