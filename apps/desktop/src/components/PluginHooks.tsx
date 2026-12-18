// A plugin's hooks and what they may do, in plain words: shown before a package is installed, and with each plugin in
// Settings → Plugins (where a repository plugin is approved)
import { Bell, FileDiff, Globe, MessageSquare, Play } from "lucide-react";

import { useT, type MessageKey as TKey } from "@/i18n";
import type { HookEvent, PluginInfo, PluginPermission } from "@/lib/types";

const HOOKS: Record<HookEvent, TKey> = {
  turn_end: "settings.pluginHookTurnEnd",
  before_merge: "settings.pluginHookBeforeMerge",
  session_created: "settings.pluginHookSessionCreated",
  compare_end: "settings.pluginHookCompareEnd",
};

const PERMISSIONS: Record<Exclude<PluginPermission, `network:${string}`>, { label: TKey; Icon: typeof Bell }> = {
  "git:read": { label: "settings.pluginPermGitRead", Icon: FileDiff },
  "checks:run": { label: "settings.pluginPermChecksRun", Icon: Play },
  "session:prompt": { label: "settings.pluginPermSessionPrompt", Icon: MessageSquare },
  notify: { label: "settings.pluginPermNotify", Icon: Bell },
};

/** The events a plugin's hooks run at, each once and in a fixed order */
export function hookEvents(p: PluginInfo): HookEvent[] {
  const on = new Set((p.hooks ?? []).map((h) => h.on));
  return (Object.keys(HOOKS) as HookEvent[]).filter((e) => on.has(e));
}

export function PluginHooksSummary({ plugin: p }: { plugin: PluginInfo }) {
  const t = useT();
  const events = hookEvents(p);
  if (!events.length) return null;
  const permissions = (p.permissions ?? []).filter((x) => x in PERMISSIONS) as (keyof typeof PERMISSIONS)[];
  const hosts = (p.permissions ?? []).flatMap((x) => (x.startsWith("network:") ? [x.slice("network:".length)] : []));
  return (
    <div className="flex flex-col gap-2">
      <section className="flex flex-col gap-1">
        <h3 className="m-0 text-xs font-medium">{t("settings.pluginInstallHooks")}</h3>
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-muted-foreground">
          {events.map((e) => (
            <li key={e}>{t(HOOKS[e])}</li>
          ))}
        </ul>
      </section>
      {permissions.length + hosts.length > 0 && (
        <section className="flex flex-col gap-1">
          <h3 className="m-0 text-xs font-medium">{t("settings.pluginInstallPermissions")}</h3>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-muted-foreground">
            {permissions.map((x) => {
              const { label, Icon } = PERMISSIONS[x];
              return (
                <li key={x} className="flex items-center gap-1.5">
                  <Icon className="size-3.5 shrink-0" aria-hidden />
                  {t(label)}
                </li>
              );
            })}
            {hosts.map((host) => (
              <li key={host} className="flex items-center gap-1.5">
                <Globe className="size-3.5 shrink-0" aria-hidden />
                {t("settings.pluginPermNetwork", { host })}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
