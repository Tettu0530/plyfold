// A plugin's secrets (schema 4): values such as a webhook URL or a token that its hooks send to the hosts they may
// reach. They are kept in the keychain; this only shows whether each is set and lets it be replaced or removed
import { Check, ExternalLink, KeyRound, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { PluginInfo, PluginSecret } from "@/lib/types";

export function PluginSecrets({ plugin: p }: { plugin: PluginInfo }) {
  const t = useT();
  const secrets = p.secrets ?? [];
  const [saved, setSaved] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const names = secrets.map((x) => x.name).join("\n");

  const load = useCallback(async () => {
    try {
      setSaved(new Set(await api.pluginSecretsSet(p.dir, names ? names.split("\n") : [])));
    } catch (e) {
      setError(String(e));
    }
  }, [p.dir, names]);
  useEffect(() => {
    void load();
  }, [load]);

  const write = async (name: string, value: string) => {
    try {
      await api.setPluginSecret(p.dir, p.repo, name, value);
      setError(null);
      await load();
    } catch (e) {
      setError(t("settings.pluginSecretFailed", { error: String(e) }));
    }
  };

  return (
    <section className="flex flex-col gap-1.5 pl-6 text-xs">
      <h3 className="m-0 text-xs font-medium">{t("settings.pluginSecrets")}</h3>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {secrets.map((x) => (
          <SecretRow key={x.name} secret={x} saved={saved.has(x.name)} onSave={(v) => write(x.name, v)} onRemove={() => write(x.name, "")} />
        ))}
      </ul>
      {error && <p className="m-0 text-error">{error}</p>}
    </section>
  );
}

function SecretRow({
  secret,
  saved,
  onSave,
  onRemove,
}: {
  secret: PluginSecret;
  saved: boolean;
  onSave: (v: string) => Promise<void>;
  onRemove: () => Promise<void>;
}) {
  const t = useT();
  const [value, setValue] = useState("");
  const id = `plugin-secret-${secret.name}`;
  const save = async () => {
    if (!value.trim()) return;
    await onSave(value);
    setValue("");
  };
  return (
    <li className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <KeyRound className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <label htmlFor={id} className="min-w-0 truncate">
          {secret.label}
        </label>
        {saved ? (
          <span className="flex items-center gap-1 text-working">
            <Check className="size-3.5" aria-hidden />
            {t("settings.pluginSecretSaved")}
          </span>
        ) : (
          <span className="text-muted-foreground">{t("settings.pluginSecretMissing")}</span>
        )}
        {secret.url && (
          <a href={secret.url} target="_blank" rel="noreferrer" className="ml-auto flex items-center gap-1 text-muted-foreground hover:text-foreground">
            <ExternalLink className="size-3.5" aria-hidden />
            {t("settings.pluginSecretGet")}
          </a>
        )}
      </div>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <input
          id={id}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={saved ? t("settings.pluginSecretReplace") : ""}
          className="h-7 min-w-0 flex-1 rounded-lg border border-input bg-transparent px-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <button type="submit" disabled={!value.trim()} className="h-7 rounded-lg border border-border px-2.5 hover:bg-accent disabled:opacity-50">
          {t("settings.pluginSecretSave")}
        </button>
        {saved && (
          <button
            type="button"
            onClick={() => void onRemove()}
            className="flex h-7 items-center gap-1 rounded-lg px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label={t("settings.pluginSecretRemove")}
          >
            <Trash2 className="size-3.5" aria-hidden />
          </button>
        )}
      </form>
    </li>
  );
}
