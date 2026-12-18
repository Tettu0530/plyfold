// Settings → Plugins: the user's plugins and those of the repositories with sessions, with their state. A repository
// plugin runs only after it is approved here, and any change to its files asks again (see docs/plugins.md)

import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { CircleX, FolderOpen, PackagePlus, Puzzle, RefreshCw, Shield } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { PluginInfo } from "@/lib/types";
import { openPackages } from "@/state/pluginPackage";
import { usePluginsVersion } from "@/state/plugins";
import { listedRecords, useStore } from "@/state/store";
import { PluginHooksSummary } from "./PluginHooks";
import { PluginSecrets } from "./PluginSecrets";

export function PluginSettings() {
  const t = useT();
  const records = useStore((s) => s.records);
  const repoKey = useMemo(() => [...new Set(listedRecords(records).flatMap((r) => (r.repo_path ? [r.repo_path] : [])))].sort().join("\n"), [records]);
  const bump = usePluginsVersion((s) => s.bump);
  // Installs elsewhere (a drop, a double-click) refresh the list too
  const version = usePluginsVersion((s) => s.n);
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setPlugins(await api.listPlugins(repoKey ? repoKey.split("\n") : []));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [repoKey]);
  useEffect(() => {
    void load();
  }, [load, version]);
  const installFile = async () => {
    const picked = await openDialog({ multiple: false, filters: [{ name: t("settings.pluginPackageFilter"), extensions: ["plyfold-plugin"] }] }).catch(
      () => null,
    );
    if (typeof picked === "string") openPackages([picked]);
  };

  // Bumping makes this list and open composers read the plugins again
  const reload = async () => {
    bump();
  };
  const setHooks = async (p: PluginInfo, enabled: boolean) => {
    try {
      await api.setPluginHooks(p.dir, enabled);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  };
  const approve = async (p: PluginInfo) => {
    if (!p.repo) return;
    try {
      await api.approvePlugin(p.repo, p.id, p.hash);
      await reload();
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-3">
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">{t("settings.pluginsHint")}</p>
        <button
          type="button"
          onClick={() => void installFile()}
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs hover:bg-accent"
        >
          <PackagePlus className="size-3.5" aria-hidden />
          {t("settings.pluginsInstallFile")}
        </button>
        <button
          type="button"
          onClick={() => void reload()}
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs hover:bg-accent"
        >
          <RefreshCw className="size-3.5" aria-hidden />
          {t("settings.pluginsReload")}
        </button>
        <button
          type="button"
          onClick={() => void api.openPluginsFolder().catch((e) => setError(String(e)))}
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs hover:bg-accent"
        >
          <FolderOpen className="size-3.5" aria-hidden />
          {t("settings.pluginsOpenFolder")}
        </button>
      </div>
      {plugins && plugins.length === 0 && <p className="text-xs text-muted-foreground">{t("settings.pluginsEmpty")}</p>}
      {plugins && plugins.length > 0 && (
        <ul className="flex flex-col divide-y divide-border rounded-[10px] border border-border">
          {plugins.map((p) => (
            <PluginRow key={`${p.scope}:${p.repo ?? ""}:${p.dir}`} plugin={p} onApprove={() => void approve(p)} onHooks={(on) => void setHooks(p, on)} />
          ))}
        </ul>
      )}
      {error && <p className="text-xs whitespace-pre-wrap text-error">{error}</p>}
    </div>
  );
}

function PluginRow({ plugin: p, onApprove, onHooks }: { plugin: PluginInfo; onApprove: () => void; onHooks: (on: boolean) => void }) {
  const t = useT();
  const hasHooks = (p.hooks ?? []).length > 0 && p.state.kind !== "invalid";
  const where = p.scope === "user" ? t("settings.pluginUser") : (p.repo?.split(/[\\/]/).pop() ?? "");
  return (
    <li className="flex flex-col gap-1.5 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <Puzzle className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 truncate text-[13px]" title={p.dir}>
          {p.name}
        </span>
        {p.version && <span className="shrink-0 font-mono text-xs text-muted-foreground tabular">{p.version}</span>}
        <span className="min-w-0 truncate text-xs text-muted-foreground" title={p.repo ?? p.dir}>
          {where}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2">
          <PluginStatus plugin={p} />
          {p.state.kind === "needs_approval" && (
            <button type="button" onClick={onApprove} className="h-7 rounded-lg border border-border px-2.5 text-xs hover:bg-accent">
              {t("settings.pluginApprove")}
            </button>
          )}
        </span>
      </div>
      {p.state.kind === "invalid" ? (
        <p className="m-0 pl-6 text-xs whitespace-pre-wrap text-error">{p.state.reason}</p>
      ) : (
        (p.commands.length > 0 || p.providers.length > 0) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-6 text-xs text-muted-foreground">
            {p.commands.map((c) => (
              <span key={c.name} className="font-mono" title={c.description}>
                /{c.name}
              </span>
            ))}
            {p.providers.map((pr) => (
              <span key={pr.id}>{pr.name}</span>
            ))}
          </div>
        )
      )}
      {hasHooks && (
        <div className="flex items-start gap-3 pl-6 text-xs">
          <div className="min-w-0 flex-1">
            <PluginHooksSummary plugin={p} />
          </div>
          <label className="flex shrink-0 items-center gap-2 text-muted-foreground">
            {t("settings.pluginHooksOn")}
            <Switch checked={p.hooks_enabled} onCheckedChange={onHooks} aria-label={t("settings.pluginHooksOn")} />
          </label>
        </div>
      )}
      {p.state.kind !== "invalid" && (p.secrets?.length ?? 0) > 0 && <PluginSecrets plugin={p} />}
    </li>
  );
}

function PluginStatus({ plugin: p }: { plugin: PluginInfo }) {
  const t = useT();
  switch (p.state.kind) {
    case "needs_approval":
      return (
        <span className="flex items-center gap-1 text-xs text-permission">
          <Shield className="size-3.5" aria-hidden />
          {t("settings.pluginNeedsApproval")}
        </span>
      );
    case "invalid":
      return (
        <span className="flex items-center gap-1 text-xs text-error">
          <CircleX className="size-3.5" aria-hidden />
          {t("settings.pluginInvalid")}
        </span>
      );
    case "shadowed":
      return <span className="text-xs text-muted-foreground">{t("settings.pluginShadowed")}</span>;
    default:
      return null;
  }
}
