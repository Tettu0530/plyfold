// Plugins screen, opened from the rail: the official plugins as cards, and the installed ones
import { ChevronLeft, PackagePlus, RefreshCw, Search, Shield } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Input } from "@/components/ui/input";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { PluginInfo, RegistryPlugin } from "@/lib/types";
import { usePluginPackage } from "@/state/pluginPackage";
import { usePluginsVersion } from "@/state/plugins";
import { listedRecords, useStore } from "@/state/store";
import { InstalledPlugins } from "./InstalledPlugins";
import { Keys } from "./Keys";
import { PluginManualInstall } from "./PluginManualInstall";
import { PluginMarket } from "./PluginMarket";
import { Segmented } from "./Segmented";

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

  const records = useStore((s) => s.records);
  const repoKey = useMemo(() => [...new Set(listedRecords(records).flatMap((r) => (r.repo_path ? [r.repo_path] : [])))].sort().join("\n"), [records]);
  // Bumping makes this screen and open composers read the plugins again; installs elsewhere (a drop, a double-click) do it too
  const version = usePluginsVersion((s) => s.n);
  const bump = usePluginsVersion((s) => s.bump);
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.listPlugins(repoKey ? repoKey.split("\n") : []).then(
      (list) => {
        setPlugins(list);
        setError(null);
      },
      (e) => setError(String(e)),
    );
  }, [repoKey, version]);
  // The official plugins are read when the screen opens and on Reload
  const [registry, setRegistry] = useState<RegistryPlugin[] | null>(null);
  const [registryError, setRegistryError] = useState<string | null>(null);
  const loadRegistry = useCallback(
    () =>
      api.registryPlugins().then(
        (list) => {
          setRegistry(list);
          setRegistryError(null);
        },
        (e) => setRegistryError(String(e)),
      ),
    [],
  );
  useEffect(() => {
    void loadRegistry();
  }, [loadRegistry]);

  const [tab, setTab] = useState<"discover" | "installed">("discover");
  const [q, setQ] = useState("");
  const query = q.trim().toLowerCase();
  const [manual, setManual] = useState(false);
  const closeManual = useCallback(() => setManual(false), []);
  const busy = usePluginPackage((s) => s.busy);
  const waiting = (plugins ?? []).some((p) => p.state.kind === "needs_approval");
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
        <div className="mx-auto flex max-w-[1040px] flex-col gap-6 px-6 py-6">
          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              label={t("settings.sectionPlugins")}
              value={tab}
              onChange={setTab}
              options={[
                { value: "discover", label: t("settings.pluginsDiscover") },
                {
                  value: "installed",
                  label: (
                    <span className="flex items-center gap-1.5">
                      {t("settings.pluginsInstalled")}
                      {plugins && <span className="font-mono text-muted-foreground tabular">{plugins.length}</span>}
                      {waiting && <Shield className="size-3.5 text-permission" aria-label={t("settings.pluginNeedsApproval")} />}
                    </span>
                  ),
                },
              ]}
            />
            <span className="grow" />
            <div className="relative w-56">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                aria-label={t("profiles.registrySearch")}
                placeholder={t("profiles.registrySearch")}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className="h-8 pl-7"
              />
            </div>
            <button
              type="button"
              aria-label={t("settings.pluginsReload")}
              title={t("settings.pluginsReload")}
              onClick={() => {
                bump();
                void loadRegistry();
              }}
              className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <RefreshCw className="size-4" aria-hidden />
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setManual(true)}
              className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-input px-3 text-xs hover:bg-accent disabled:opacity-50"
            >
              <PackagePlus className="size-3.5" aria-hidden />
              {t("settings.pluginsManual")}
            </button>
          </div>
          {error && <p className="m-0 text-xs whitespace-pre-wrap text-error">{error}</p>}
          {tab === "discover" ? (
            <PluginMarket plugins={registry} installed={plugins ?? []} error={registryError} query={query} />
          ) : (
            <InstalledPlugins plugins={plugins} registry={registry} query={query} onChanged={bump} />
          )}
        </div>
        {manual && <PluginManualInstall onClose={closeManual} />}
      </div>
    </div>
  );
}
