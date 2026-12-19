// A plugin's hooks and what they may do, in plain words: shown before a package is installed, and with each plugin in
// Settings → Plugins (where a repository plugin is approved). Laid out as label and value rows, so the settings list
// can add its own rows (keys) to the same grid
import { Bell, FileDiff, Globe, ListTodo, MessageSquare, Play } from "lucide-react";
import type { ReactNode } from "react";

import { useT, type MessageKey as TKey } from "@/i18n";
import type { HookEvent, PluginInfo, PluginPermission } from "@/lib/types";

const HOOKS: Record<HookEvent, TKey> = {
  turn_end: "settings.pluginHookTurnEnd",
  before_merge: "settings.pluginHookBeforeMerge",
  session_created: "settings.pluginHookSessionCreated",
  compare_end: "settings.pluginHookCompareEnd",
  permission_request: "settings.pluginHookPermissionRequest",
  pr_create: "settings.pluginHookPrCreate",
  branch_status: "settings.pluginHookBranchStatus",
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

/** A label and its value in a plugin's details */
export function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0">{children}</dd>
    </>
  );
}

/** The grid the rows go in */
export function DetailGrid({ children }: { children: ReactNode }) {
  return <dl className="m-0 grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">{children}</dl>;
}

/** Whether a plugin runs any code: hooks or sources */
export function runsCode(p: PluginInfo): boolean {
  return hookEvents(p).length > 0 || (p.sources ?? []).length > 0;
}

/** When the hooks run, the lists it reads, and what they may do, as rows for a DetailGrid */
export function PluginHookRows({ plugin: p }: { plugin: PluginInfo }) {
  const t = useT();
  const events = hookEvents(p);
  const sources = p.sources ?? [];
  if (!events.length && !sources.length) return null;
  const permissions = (p.permissions ?? []).filter((x) => x in PERMISSIONS) as (keyof typeof PERMISSIONS)[];
  const hosts = (p.permissions ?? []).flatMap((x) => (x.startsWith("network:") ? [x.slice("network:".length)] : []));
  const can = [
    ...permissions.map((x) => ({ key: x, Icon: PERMISSIONS[x].Icon, text: t(PERMISSIONS[x].label) })),
    ...hosts.map((host) => ({ key: host, Icon: Globe, text: t("settings.pluginPermNetwork", { host }) })),
  ];
  return (
    <>
      {events.length > 0 && (
        <DetailRow label={t("settings.pluginInstallHooks")}>
          <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0">
            {events.map((e) => (
              <li key={e}>{t(HOOKS[e])}</li>
            ))}
          </ul>
        </DetailRow>
      )}
      {sources.length > 0 && (
        <DetailRow label={t("settings.pluginInstallSources")}>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {sources.map((s) => (
              <li key={s.id} className="flex items-center gap-1.5">
                <ListTodo className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 truncate">{s.name}</span>
              </li>
            ))}
          </ul>
        </DetailRow>
      )}
      {can.length > 0 && (
        <DetailRow label={t("settings.pluginInstallPermissions")}>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {can.map(({ key, Icon, text }) => (
              <li key={key} className="flex items-center gap-1.5">
                <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 truncate">{text}</span>
              </li>
            ))}
          </ul>
        </DetailRow>
      )}
    </>
  );
}

/** The same rows on their own, for the install dialog */
export function PluginHooksSummary({ plugin }: { plugin: PluginInfo }) {
  if (!runsCode(plugin)) return null;
  return (
    <DetailGrid>
      <PluginHookRows plugin={plugin} />
    </DetailGrid>
  );
}
