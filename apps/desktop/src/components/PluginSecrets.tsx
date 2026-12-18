// A plugin's secrets (schema 4): values such as a webhook URL or a token that its hooks send to the hosts they may
// reach. They are kept in the keychain; this only shows whether each is set and lets it be set, replaced or removed
import { Check, ExternalLink, KeyRound, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { PluginInfo, PluginSecret } from "@/lib/types";

/** Which of a plugin's secrets are saved, and a way to save or remove one */
export function usePluginSecrets(p: PluginInfo) {
  const t = useT();
  const [saved, setSaved] = useState<Set<string> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const names = (p.secrets ?? []).map((x) => x.name).join("\n");

  const load = useCallback(async () => {
    if (!names) return setSaved(new Set());
    try {
      setSaved(new Set(await api.pluginSecretsSet(p.dir, names.split("\n"))));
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
      return true;
    } catch (e) {
      setError(t("settings.pluginSecretFailed", { error: String(e) }));
      return false;
    }
  };
  const missing = saved ? (p.secrets ?? []).filter((x) => !saved.has(x.name)).length : 0;
  return { saved, missing, error, write };
}

/** One secret: its name, whether it is saved, and a field that opens to set or replace it */
export function SecretItem({ secret, saved, onWrite }: { secret: PluginSecret; saved: boolean; onWrite: (value: string) => Promise<boolean> }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const id = `plugin-secret-${secret.name}`;
  const save = async () => {
    if (!value.trim()) return;
    if (await onWrite(value)) {
      setValue("");
      setEditing(false);
    }
  };
  return (
    <li className="flex flex-col gap-1.5">
      <div className="flex min-h-7 items-center gap-2">
        <KeyRound className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <label htmlFor={id} className="min-w-0 truncate">
          {secret.label}
        </label>
        {saved ? (
          <span className="flex shrink-0 items-center gap-1 text-working">
            <Check className="size-3.5" aria-hidden />
            {t("settings.pluginSecretSaved")}
          </span>
        ) : (
          <span className="shrink-0 text-muted-foreground">{t("settings.pluginSecretMissing")}</span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {secret.url && (
            <a
              href={secret.url}
              target="_blank"
              rel="noreferrer"
              className="flex h-7 items-center gap-1 rounded-lg px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ExternalLink className="size-3.5" aria-hidden />
              {t("settings.pluginSecretGet")}
            </a>
          )}
          {!editing && (
            <button type="button" onClick={() => setEditing(true)} className="h-7 rounded-lg border border-border px-2.5 hover:bg-accent">
              {saved ? t("settings.pluginSecretReplace") : t("settings.pluginSecretSet")}
            </button>
          )}
          {saved && !editing && (
            <button
              type="button"
              onClick={() => void onWrite("")}
              title={t("settings.pluginSecretRemove")}
              aria-label={t("settings.pluginSecretRemove")}
              className="flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Trash2 className="size-3.5" aria-hidden />
            </button>
          )}
        </span>
      </div>
      {editing && (
        <form
          className="flex items-center gap-2 pl-5.5"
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
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setEditing(false);
              }
            }}
            className="h-7 min-w-0 flex-1 rounded-lg border border-input bg-transparent px-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <button type="submit" disabled={!value.trim()} className="h-7 rounded-lg bg-primary px-2.5 text-primary-foreground disabled:opacity-50">
            {t("settings.pluginSecretSave")}
          </button>
          <button type="button" onClick={() => setEditing(false)} className="h-7 rounded-lg px-2.5 text-muted-foreground hover:bg-accent hover:text-foreground">
            {t("common.cancel")}
          </button>
        </form>
      )}
    </li>
  );
}
