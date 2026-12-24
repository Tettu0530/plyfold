// The official plugins as cards, from the plyfold-plugins repository. Installing one downloads its package and shows what
// it adds before anything is installed
import { ArrowUpCircle, Check, ExternalLink, PackagePlus, Puzzle } from "lucide-react";

import { useT } from "@/i18n";
import { isNewer } from "@/lib/pluginVersion";
import type { PluginInfo, RegistryPlugin } from "@/lib/types";
import { openRegistryPlugin, usePluginPackage } from "@/state/pluginPackage";
import { Spinner } from "./icons";
import { openLink } from "./pane/Markdown";

/** The registry's newer version of an installed plugin that this Plyfold can run */
export function pluginUpdate(p: PluginInfo, registry: RegistryPlugin[] | null): RegistryPlugin | undefined {
  return p.scope === "user" ? registry?.find((r) => r.id === p.id && !r.needs_newer && isNewer(r.version, p.version)) : undefined;
}

/** `plugins`: null while the list is read */
export function PluginMarket({
  plugins,
  installed,
  error,
  query,
}: {
  plugins: RegistryPlugin[] | null;
  installed: PluginInfo[];
  error: string | null;
  query: string;
}) {
  const t = useT();
  if (error)
    return (
      <p role="alert" className="m-0 text-xs whitespace-pre-wrap text-error">
        {error}
      </p>
    );
  if (!plugins)
    return (
      <p className="m-0 flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3.5" aria-hidden />
        {t("profiles.registryLoading")}
      </p>
    );
  const shown = plugins.filter((p) => !query || `${p.name} ${p.id} ${p.description}`.toLowerCase().includes(query));
  if (shown.length === 0) return <p className="m-0 text-xs text-muted-foreground">{t("settings.pluginsNoMatch")}</p>;
  return (
    <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4 p-0">
      {shown.map((p) => (
        <Card key={p.id} plugin={p} installed={installed.find((i) => i.scope === "user" && i.id === p.id)} />
      ))}
    </ul>
  );
}

function Card({ plugin: p, installed }: { plugin: RegistryPlugin; installed?: PluginInfo }) {
  const t = useT();
  const downloading = usePluginPackage((s) => s.downloading);
  const update = installed && isNewer(p.version, installed.version);
  return (
    <li data-plugin-card={p.id} className="flex flex-col overflow-hidden rounded-[10px] border border-border bg-card">
      {/* The pictures are drawn for a dark background, so they keep one in every theme. */}
      <div data-theme={p.thumbnail ? "dark" : undefined} className="relative flex aspect-[2/1] items-center justify-center border-b bg-background">
        {p.thumbnail ? (
          <img src={`data:image/svg+xml,${encodeURIComponent(p.thumbnail)}`} alt="" className="absolute inset-0 size-full object-cover" draggable={false} />
        ) : (
          <Puzzle className="size-12 text-muted-foreground" strokeWidth={1.25} aria-hidden />
        )}
      </div>
      <div className="flex grow flex-col gap-1 p-4">
        <div className="flex min-w-0 items-baseline gap-2">
          <h2 className="m-0 min-w-0 truncate text-sm font-medium">{p.name}</h2>
          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular">{p.version}</span>
        </div>
        <p className="m-0 line-clamp-3 text-xs leading-relaxed text-muted-foreground" title={p.description}>
          {p.description}
        </p>
        <div className="mt-auto flex items-center gap-2 pt-3">
          <button
            type="button"
            aria-label={t("settings.pluginSource", { name: p.name })}
            title={t("settings.pluginSource", { name: p.name })}
            onClick={() => openLink(p.source_url)}
            className="-ml-1.5 flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ExternalLink className="size-4" aria-hidden />
          </button>
          <span className="grow" />
          {installed && !update ? (
            <span className="flex h-8 items-center gap-1.5 text-xs text-muted-foreground">
              <Check className="size-3.5" aria-hidden />
              {t("settings.pluginsInstalled")}
            </span>
          ) : p.needs_newer ? (
            <span className="text-right text-xs text-muted-foreground">{t("settings.pluginNeedsNewer")}</span>
          ) : (
            <button
              type="button"
              disabled={downloading !== null}
              onClick={() => openRegistryPlugin(p.id, p.name)}
              className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-input px-3 text-xs hover:bg-accent disabled:opacity-50"
            >
              {downloading === p.id ? (
                <Spinner className="size-3.5" aria-hidden />
              ) : update ? (
                <ArrowUpCircle className="size-3.5" aria-hidden />
              ) : (
                <PackagePlus className="size-3.5" aria-hidden />
              )}
              {update ? t("profiles.registryUpdate", { version: p.version }) : t("settings.pluginInstall")}
            </button>
          )}
        </div>
      </div>
    </li>
  );
}
