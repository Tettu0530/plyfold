// The Plugins screen's Installed tab: the user's plugins and those of the repositories with sessions, with their state. A repository
// plugin runs only after it is approved here, and any change to its files asks again (see docs/plugins.md)

import { ArrowUpCircle, ChevronRight, CircleX, KeyRound, Puzzle, Shield, Trash2 } from "lucide-react";
import { useState } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api";
import type { PluginInfo, RegistryPlugin } from "@/lib/types";
import { openRegistryPlugin, usePluginPackage } from "@/state/pluginPackage";
import { useStore } from "@/state/store";
import { Spinner } from "./icons";
import { DetailGrid, DetailRow, hasHookRows, PluginHookRows } from "./PluginHooks";
import { pluginUpdate } from "./PluginMarket";
import { SecretItem, usePluginSecrets } from "./PluginSecrets";
import { PluginThemeSamples } from "./ThemePicker";

/** `plugins`: null while they are read. `onChanged` reads them again */
export function InstalledPlugins({
  plugins,
  registry,
  query,
  onChanged,
}: {
  plugins: PluginInfo[] | null;
  registry: RegistryPlugin[] | null;
  query: string;
  onChanged: () => void;
}) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  const run = async (f: () => Promise<void>) => {
    setError(null);
    try {
      await f();
      onChanged();
    } catch (e) {
      setError(String(e));
    }
  };
  const shown = (plugins ?? []).filter((p) => !query || `${p.name} ${p.id} ${p.description ?? ""}`.toLowerCase().includes(query));
  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 max-w-[720px] text-xs leading-relaxed text-muted-foreground">{t("settings.pluginsHint")}</p>
      {plugins && shown.length === 0 && (
        <p className="m-0 text-xs text-muted-foreground">{t(plugins.length ? "settings.pluginsNoMatch" : "settings.pluginsEmpty")}</p>
      )}
      {shown.length > 0 && (
        <ul className="flex flex-col divide-y divide-border rounded-[10px] border border-border">
          {shown.map((p) => (
            <PluginRow
              key={`${p.scope}:${p.repo ?? ""}:${p.dir}`}
              plugin={p}
              update={pluginUpdate(p, registry)}
              onApprove={() => void run(async () => void (p.repo && (await api.approvePlugin(p.repo, p.id, p.hash))))}
              onHooks={(on) => void run(() => api.setPluginHooks(p.dir, on))}
              onRemove={() => run(() => api.removePlugin(p.dir))}
            />
          ))}
        </ul>
      )}
      {error && <p className="m-0 text-xs whitespace-pre-wrap text-error">{error}</p>}
    </div>
  );
}

function PluginRow({
  plugin: p,
  update,
  onApprove,
  onHooks,
  onRemove,
}: {
  plugin: PluginInfo;
  update?: RegistryPlugin;
  onApprove: () => void;
  onHooks: (on: boolean) => void;
  onRemove: () => Promise<void>;
}) {
  const t = useT();
  const downloading = usePluginPackage((s) => s.downloading);
  const [open, setOpen] = useState(false);
  const invalid = p.state.kind === "invalid";
  const hasHooks = (p.hooks ?? []).length > 0 && !invalid;
  const secrets = usePluginSecrets(p);
  const where = p.scope === "user" ? t("settings.pluginUser") : (p.repo?.split(/[\\/]/).pop() ?? "");
  const hasDetails =
    !invalid && (p.commands.length > 0 || p.providers.length > 0 || (p.themes?.length ?? 0) > 0 || (p.secrets?.length ?? 0) > 0 || hasHookRows(p));
  const detailsId = `plugin-details-${p.scope}-${p.id}`;
  return (
    <li className="flex flex-col">
      <div className="flex min-h-11 items-center gap-2 px-3 py-2">
        <button
          type="button"
          disabled={!hasDetails}
          onClick={() => setOpen((o) => !o)}
          aria-expanded={hasDetails ? open : undefined}
          aria-controls={hasDetails ? detailsId : undefined}
          className="-my-1 -ml-1 flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1 py-1 text-left enabled:hover:bg-accent/50"
        >
          <ChevronRight
            className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90", !hasDetails && "invisible")}
            aria-hidden
          />
          <Puzzle className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 truncate text-[13px]" title={p.dir}>
            {p.name}
          </span>
          {p.version && <span className="shrink-0 font-mono text-xs text-muted-foreground tabular">{p.version}</span>}
          <span className="min-w-0 truncate text-xs text-muted-foreground" title={p.repo ?? p.dir}>
            {where}
          </span>
        </button>
        <span className="flex shrink-0 items-center gap-3">
          {secrets.missing > 0 && !invalid && (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <KeyRound className="size-3.5" aria-hidden />
              {t("settings.pluginSecretsMissing")}
            </span>
          )}
          <PluginStatus plugin={p} />
          {update && (
            <button
              type="button"
              disabled={downloading !== null}
              onClick={() => openRegistryPlugin(update.id, update.name)}
              className="flex h-7 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs hover:bg-accent disabled:opacity-50"
            >
              {downloading === p.id ? <Spinner className="size-3.5" aria-hidden /> : <ArrowUpCircle className="size-3.5" aria-hidden />}
              {t("profiles.registryUpdate", { version: update.version })}
            </button>
          )}
          {p.state.kind === "needs_approval" && (
            <button type="button" onClick={onApprove} className="h-7 rounded-lg border border-border px-2.5 text-xs hover:bg-accent">
              {t("settings.pluginApprove")}
            </button>
          )}
          {hasHooks && (
            <Switch checked={p.hooks_enabled} onCheckedChange={onHooks} aria-label={t("settings.pluginHooksOn")} title={t("settings.pluginHooksOn")} />
          )}
          {p.scope === "user" && <RemovePlugin plugin={p} onRemove={onRemove} />}
        </span>
      </div>
      {invalid && p.state.kind === "invalid" && <p className="m-0 px-3 pb-2.5 pl-[2.375rem] text-xs whitespace-pre-wrap text-error">{p.state.reason}</p>}
      {open && hasDetails && (
        <div id={detailsId} className="flex flex-col gap-2 px-3 pb-3 pl-[2.375rem]">
          {p.description && <p className="m-0 text-xs text-muted-foreground">{p.description}</p>}
          <DetailGrid>
            {p.commands.length > 0 && (
              <DetailRow label={t("settings.pluginInstallCommands")}>
                <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0 font-mono">
                  {p.commands.map((c) => (
                    <li key={c.name} title={c.description}>
                      /{c.name}
                    </li>
                  ))}
                </ul>
              </DetailRow>
            )}
            {p.providers.length > 0 && (
              <DetailRow label={t("settings.pluginInstallProviders")}>
                <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0">
                  {p.providers.map((pr) => (
                    <li key={pr.id}>{pr.name}</li>
                  ))}
                </ul>
              </DetailRow>
            )}
            {(p.themes?.length ?? 0) > 0 && (
              <DetailRow label={t("settings.pluginThemes")}>
                <PluginThemeSamples plugin={p} />
              </DetailRow>
            )}
            <PluginHookRows plugin={p} />
            {(p.secrets?.length ?? 0) > 0 && (
              <DetailRow label={t("settings.pluginSecrets")}>
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {(p.secrets ?? []).map((x) => (
                    <SecretItem key={x.name} secret={x} saved={secrets.saved?.has(x.name) ?? false} onWrite={(v) => secrets.write(x.name, v)} />
                  ))}
                </ul>
              </DetailRow>
            )}
          </DetailGrid>
          {secrets.error && <p className="m-0 text-xs text-error">{secrets.error}</p>}
        </div>
      )}
    </li>
  );
}

function RemovePlugin({ plugin: p, onRemove }: { plugin: PluginInfo; onRemove: () => Promise<void> }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // Profiles keep their base URL and key, but lose the plugin's model list and usage
  const profiles = useStore((s) => s.profiles);
  const users = profiles.filter((x) => x.provider && p.providers.some((pr) => pr.id === x.provider)).map((x) => x.label || x.name);
  const label = t("settings.pluginRemove", { name: p.name });
  return (
    <Popover open={open} onOpenChange={(o) => !busy && setOpen(o)}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          className="flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-error data-[state=open]:bg-accent"
        >
          <Trash2 className="size-3.5" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent inset="compact" align="end" aria-label={label} className="flex w-72 flex-col gap-0.5 text-xs">
        <p className="m-0 px-2 py-1.5 leading-relaxed text-muted-foreground">
          {t("settings.pluginRemoveNote")}
          {users.length > 0 && <> {t("settings.pluginRemoveProfiles", { profiles: users.join(", ") })}</>}
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onRemove().finally(() => {
              setBusy(false);
              setOpen(false);
            });
          }}
          className="flex min-h-7 items-center gap-2 rounded-md px-2 py-1 text-left text-error hover:bg-error/10 disabled:opacity-50"
        >
          <Trash2 className="size-3.5 shrink-0" aria-hidden />
          {label}
        </button>
      </PopoverContent>
    </Popover>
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
