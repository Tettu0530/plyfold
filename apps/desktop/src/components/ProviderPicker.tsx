// Plugin providers in the profile form: picking one fills the custom provider's base URL for the agent, and its
// models are offered as the profile's model (see docs/plugins.md)

import { ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { Provider, ProviderModel } from "@/lib/types";
import { usePluginsVersion } from "@/state/plugins";
import { Segmented } from "./Segmented";

/** The API family an agent speaks to a custom provider */
export function providerFamily(agent: string): "anthropic" | "openai" | null {
  if (agent === "claude") return "anthropic";
  if (agent === "codex" || agent === "opencode") return "openai";
  return null;
}

/** The user's plugin providers that serve this agent */
export function useProviders(agent: string): Provider[] {
  const n = usePluginsVersion((s) => s.n);
  const [providers, setProviders] = useState<Provider[]>([]);
  useEffect(() => {
    let live = true;
    api
      .listProviders()
      .then((all) => live && setProviders(all))
      .catch(() => live && setProviders([]));
    return () => {
      live = false;
    };
  }, [n]);
  const family = providerFamily(agent);
  return family ? providers.filter((p) => !!p.endpoints[family]) : [];
}

export function ProviderIcon({ provider, className = "size-3.5" }: { provider: Provider; className?: string }) {
  // As an image, so nothing in the SVG can run
  return provider.icon_svg ? <img src={`data:image/svg+xml;utf8,${encodeURIComponent(provider.icon_svg)}`} alt="" className={className} /> : null;
}

/** "Enter by hand" or one of the providers */
export function ProviderChoice({ providers, value, onPick }: { providers: Provider[]; value: string | null; onPick: (p: Provider | null) => void }) {
  const t = useT();
  return (
    <div className="flex flex-col gap-1.5">
      <span className="font-medium">{t("profiles.provider")}</span>
      <Segmented<string>
        label={t("profiles.provider")}
        className="self-start"
        value={value ?? ""}
        onChange={(id) => onPick(providers.find((p) => p.id === id) ?? null)}
        options={[
          { value: "", label: <span className="px-2">{t("profiles.providerManual")}</span> },
          ...providers.map((p) => ({
            value: p.id,
            label: (
              <span className="flex items-center gap-1.5 px-2">
                <ProviderIcon provider={p} />
                {p.name}
              </span>
            ),
          })),
        ]}
      />
    </div>
  );
}

/** Where to get a key for the provider */
export function ProviderKeyLink({ provider }: { provider: Provider }) {
  const t = useT();
  const url = provider.key?.url;
  if (!url) return null;
  return (
    <button
      type="button"
      onClick={() => void api.openUrl(url)}
      className="flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground"
    >
      <ExternalLink className="size-3.5" aria-hidden />
      {t("profiles.providerGetKey", { provider: provider.name })}
    </button>
  );
}

/** The provider's models, read with the typed key or the saved profile's key (null until read) */
export function useProviderModels(provider: Provider | null, key: string | null, profile: string | null) {
  const [models, setModels] = useState<ProviderModel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const typed = key?.trim() || null;
  useEffect(() => {
    setModels(null);
    setError(null);
    if (!provider?.models || (!typed && !profile)) return;
    let live = true;
    // Wait for the key to be typed in full
    const timer = setTimeout(() => {
      api.providerModels(provider.id, typed, typed ? null : profile).then(
        (m) => live && setModels(m),
        (e) => live && setError(String(e)),
      );
    }, 400);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [provider, typed, profile]);
  return { models, error };
}
