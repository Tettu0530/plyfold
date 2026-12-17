import { ArrowDown, ArrowUp, ChevronLeft, CircleAlert, CircleCheck, Coins, Lock, Plus, RotateCw, Save, TriangleAlert, Unlock, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { type MessageKey, useT, currentLang } from "@/i18n";
import { api } from "@/lib/api";
import { money, seconds, tokens } from "@/lib/format";
import { usagePeriodStart, type UsagePeriod } from "@/lib/profileUsage";
import type {
  AuthKind,
  CheckResult,
  DailyLimit,
  McpAuthKind,
  McpEnvForm,
  McpHeaderForm,
  McpServerForm,
  McpTransport,
  ProfileDetail,
  ProfileForm,
  ProfileSummary,
  ProfileUsage,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore, isListedRecord } from "@/state/store";
import { agentName, ProfileOption, profileTitle, ProviderLogo, Spinner } from "./icons";
import { Keys } from "./Keys";
import { ProviderChoice, ProviderKeyLink, useProviderModels, useProviders, providerFamily } from "./ProviderPicker";
import { Segmented } from "./Segmented";
import { QuotaSection, supportsQuota } from "./QuotaSection";
import { RegistryList } from "./RegistryList";

const AUTH_LABEL: Record<AuthKind, MessageKey> = { api: "profiles.authApi", login: "profiles.authLogin", custom: "profiles.authCustom" };
const AUTH_ORDER: AuthKind[] = ["api", "login", "custom"];

// Same mapping as plyfold-profile's edit.rs (for display before saving; after saving the engine's value is used)
const KEY_VAR: Record<string, Partial<Record<AuthKind, string>>> = {
  claude: { api: "ANTHROPIC_API_KEY", custom: "ANTHROPIC_AUTH_TOKEN" },
  codex: { api: "OPENAI_API_KEY", custom: "PLYFOLD_PROVIDER_KEY" },
  "antigravity-acp": { api: "GEMINI_API_KEY", custom: "GEMINI_API_KEY" },
  opencode: { api: "OPENAI_API_KEY", custom: "OPENCODE_PROVIDER_KEY" },
};

function summaryAuth(p: ProfileSummary): AuthKind {
  return p.custom_provider ? "custom" : p.keyed ? "api" : "login";
}

/** Profiles screen. Expands out of the sidebar's Profiles item */
export function ProfilesView() {
  const view = useStore((s) => s.profilesView);
  if (!view) return null;
  return <ProfilesViewContent view={view} />;
}

function ProfilesViewContent({ view }: { view: NonNullable<ReturnType<typeof useStore.getState>["profilesView"]> }) {
  const t = useT();
  const profiles = useStore((s) => s.profiles);
  const records = useStore((s) => s.records);
  const close = useStore((s) => s.closeProfiles);

  const agents = useMemo(() => profiles.filter((p) => p.name === p.agent && (p.agent !== "mock" || import.meta.env.DEV)).map((p) => p.agent), [profiles]);
  const [agent, setAgent] = useState<string>("claude");
  // Selected profile. null means a new one
  const [selected, setSelected] = useState<string | null>("claude");
  const [checks, setChecks] = useState<Record<string, CheckResult>>({});
  // The ACP Registry list in place of the agent's profiles
  const [registry, setRegistry] = useState(false);
  const [usageRequest, setUsageRequest] = useState<{ period: UsagePeriod }>({ period: "today" });
  const [usageResponse, setUsageResponse] = useState<{
    view: typeof view;
    request: typeof usageRequest;
    byProfile: Map<string, ProfileUsage> | null;
  }>();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
      else close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  useEffect(() => {
    let active = true;
    void api.usageSummary({ since: usagePeriodStart(usageRequest.period) }).then(
      (usage) => {
        if (active) setUsageResponse({ view, request: usageRequest, byProfile: new Map(usage.map((row) => [row.profile, row])) });
      },
      () => {
        if (active) setUsageResponse({ view, request: usageRequest, byProfile: null });
      },
    );
    return () => {
      active = false;
    };
  }, [view, usageRequest]);

  const sessionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const record of Object.values(records)) {
      if (!isListedRecord(record)) continue;
      counts.set(record.profile, (counts.get(record.profile) ?? 0) + 1);
    }
    return counts;
  }, [records]);

  const usage = usageResponse?.view === view && usageResponse.request === usageRequest ? usageResponse.byProfile : undefined;
  const rows = profiles
    .filter((p) => p.agent === agent)
    .sort((a, b) => Number(b.name === b.agent) - Number(a.name === a.agent) || a.name.localeCompare(b.name));
  const sessionCount = (name: string) => sessionCounts.get(name) ?? 0;
  const pickAgent = (a: string) => {
    setRegistry(false);
    setAgent(a);
    setSelected(a);
  };

  return (
    <div data-profiles-view role="dialog" aria-label={t("profiles.title")} className="absolute inset-0 z-40 flex flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b pr-3 pl-2">
        <button
          type="button"
          onClick={close}
          className="flex h-7 items-center gap-1 rounded-lg pr-2 pl-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ChevronLeft className="size-4" aria-hidden />
          {t("profiles.back")}
          <Keys keys={["esc"]} />
        </button>
        <span className="text-muted-foreground">/</span>
        <span className="font-medium">{t("profiles.title")}</span>
      </div>

      <div className="flex min-h-0 grow">
        <nav aria-label={t("profiles.agents")} className="flex w-[220px] shrink-0 flex-col gap-0.5 border-r bg-sidebar p-2">
          {agents.map((a) => (
            <button
              key={a}
              type="button"
              aria-current={a === agent && !registry ? "page" : undefined}
              onClick={() => pickAgent(a)}
              className={cn(
                "flex h-7 items-center gap-2 rounded-lg px-2 hover:bg-accent",
                a === agent && !registry ? "bg-muted font-medium" : "text-muted-foreground",
              )}
            >
              <ProviderLogo agent={a} className="size-3.5" />
              <span className="grow text-left">{agentName(a)}</span>
              <span className="font-mono text-xs text-muted-foreground tabular">{profiles.filter((p) => p.agent === a).length}</span>
            </button>
          ))}
          <button
            type="button"
            aria-current={registry ? "page" : undefined}
            onClick={() => setRegistry(true)}
            className={cn("mt-1 flex h-7 items-center gap-2 rounded-lg px-2 hover:bg-accent", registry ? "bg-muted font-medium" : "text-muted-foreground")}
          >
            <Plus className="size-3.5" aria-hidden />
            <span className="grow text-left">{t("profiles.addAgent")}</span>
          </button>
          <span className="grow" />
          <p className="px-2 pb-1 text-xs leading-relaxed text-muted-foreground">{t("profiles.keychainNote")}</p>
        </nav>

        {registry ? (
          <RegistryList onAdded={(id) => pickAgent(id)} />
        ) : (
          <>
            <section aria-label={t("profiles.agentProfiles", { agent: agentName(agent) })} className="flex w-[340px] shrink-0 flex-col border-r">
              <div className="flex h-12 shrink-0 items-center gap-2 px-4">
                <h1 className="text-base font-semibold">{agentName(agent)}</h1>
                <span className="grow" />
                <button
                  type="button"
                  onClick={() => setSelected(null)}
                  className="flex h-7 items-center gap-1.5 rounded-lg border border-input px-2 hover:bg-accent"
                >
                  <Plus className="size-3.5" aria-hidden />
                  {t("profiles.add")}
                </button>
              </div>
              <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 px-4">
                <span className="grow text-xs text-muted-foreground">{t("profiles.usage")}</span>
                <Segmented<UsagePeriod>
                  label={t("profiles.usagePeriod")}
                  value={usageRequest.period}
                  options={[
                    { value: "today", label: t("profiles.usageToday") },
                    { value: "week", label: t("profiles.usageWeek") },
                    { value: "month", label: t("profiles.usageMonth") },
                  ]}
                  onChange={(period) => {
                    if (period !== usageRequest.period) setUsageRequest({ period });
                  }}
                />
                {usage === undefined && (
                  <span role="status" className="flex basis-full items-center gap-1.5 text-xs text-muted-foreground">
                    <Spinner className="size-3" aria-hidden />
                    {t("profiles.usageLoading")}
                  </span>
                )}
                {usage === null && (
                  <div className="flex basis-full flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                    <span role="status" className="flex items-center gap-1.5 text-error">
                      <CircleAlert className="size-3" aria-hidden />
                      {t("profiles.usageError")}
                    </span>
                    <button
                      type="button"
                      onClick={() => setUsageRequest({ period: usageRequest.period })}
                      className="flex items-center gap-1 rounded-lg px-1.5 py-0.5 hover:bg-accent"
                    >
                      <RotateCw className="size-3" aria-hidden />
                      {t("profiles.usageRetry")}
                    </button>
                  </div>
                )}
              </div>
              <div role="listbox" aria-label={t("profiles.title")} className="flex min-h-0 grow flex-col gap-1 overflow-y-auto px-2 pb-2">
                {rows.map((p) => {
                  const c = checks[p.name];
                  const on = p.name === selected;
                  const name = profileTitle(p);
                  return (
                    <button
                      key={p.name}
                      type="button"
                      role="option"
                      aria-selected={on}
                      onClick={() => setSelected(p.name)}
                      className={cn(
                        "flex flex-col gap-1 rounded-lg border px-3 py-2 text-left",
                        on ? "border-foreground/40 bg-muted" : "border-transparent hover:bg-accent",
                      )}
                    >
                      <span className="flex items-center gap-2">
                        <span className="flex min-w-0 grow items-center gap-2">
                          <span className="min-w-0 truncate font-medium" title={name}>
                            {name}
                          </span>
                          <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">{t(AUTH_LABEL[summaryAuth(p)])}</span>
                        </span>
                        <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">
                          {t("profiles.sessionCount", { count: sessionCount(p.name) })}
                        </span>
                      </span>
                      {usage && <ProfileUsageRow usage={usage.get(p.name)} />}
                      {c && (
                        <span className={cn("flex items-center gap-1.5 text-xs", c.ok ? "text-muted-foreground" : "text-error")}>
                          {c.ok ? <CircleCheck className="size-3 text-working" aria-hidden /> : <CircleAlert className="size-3" aria-hidden />}
                          <span className="truncate">
                            {c.ok
                              ? t("profiles.replied", { model: c.reported_model ?? c.configured_model ?? t("profiles.noModelName") })
                              : t("profiles.cannotConnect")}
                          </span>
                          {c.ok && c.first_text_ms !== null && <span className="ml-auto font-mono tabular">{seconds(c.first_text_ms)}</span>}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </section>

            <main className="min-w-0 grow overflow-y-auto">
              {selected === agent ? (
                <DefaultProfile key={agent} agent={agent} />
              ) : (
                <Editor
                  key={selected ?? `new:${agent}`}
                  agent={agent}
                  name={selected}
                  sessions={selected ? sessionCount(selected) : 0}
                  check={selected ? checks[selected] : undefined}
                  onCheck={(name, r) => setChecks((c) => ({ ...c, [name]: r }))}
                  onSaved={(name) => setSelected(name)}
                  onDeleted={() => setSelected(agent)}
                />
              )}
            </main>
          </>
        )}
      </div>
    </div>
  );
}

function ProfileUsageRow({ usage }: { usage: ProfileUsage | undefined }) {
  const t = useT();
  if (!usage) return <span className="text-xs text-muted-foreground">{t("profiles.usageEmpty")}</span>;
  const metrics = [
    { icon: ArrowUp, label: t("transcript.inputTokens"), value: usage.input === null ? null : tokens(usage.input) },
    { icon: ArrowDown, label: t("transcript.outputTokens"), value: usage.output === null ? null : tokens(usage.output) },
    { icon: Coins, label: t("profiles.usageCost"), value: usage.cost === null || !usage.currency ? null : money(usage.cost, usage.currency) },
  ];
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-xs text-muted-foreground tabular">
      {metrics.map(({ icon: Icon, label, value }) => (
        <span key={label} title={label} className="flex items-center gap-1">
          <Icon className="size-3" aria-hidden />
          <span className="sr-only">{label} </span>
          {value ?? (
            <>
              <span aria-hidden>—</span>
              <span className="sr-only">{t("profiles.usageUnavailable")}</span>
            </>
          )}
        </span>
      ))}
    </span>
  );
}

function DefaultProfile({ agent }: { agent: string }) {
  const t = useT();
  return (
    <div className="mx-auto flex max-w-[640px] flex-col gap-2 px-6 py-8">
      <h2 className="text-base font-semibold">default</h2>
      <p className="text-muted-foreground">{t("profiles.defaultDetail", { agent: agentName(agent) })}</p>
      {supportsQuota(agent) && (
        <div className="mt-4">
          <QuotaSection key={agent} profile={agent} />
        </div>
      )}
      <div className="mt-4">
        <DailyLimitEditor name={agent} />
      </div>
    </div>
  );
}

function ArgsField({ args, onChange, label }: { args: string[]; onChange: (args: string[]) => void; label: string }) {
  const [text, setText] = useState(args.join(" "));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setText(args.join(" "));
  }, [args, focused]);
  return (
    <Input
      value={focused ? text : args.join(" ")}
      aria-label={label}
      placeholder={label}
      onFocus={() => {
        setText(args.join(" "));
        setFocused(true);
      }}
      onBlur={() => setFocused(false)}
      onChange={(e) => {
        setText(e.target.value);
        onChange(e.target.value.split(/\s+/).filter(Boolean));
      }}
      className="h-8 font-mono text-xs"
    />
  );
}

function emptyMcpServer(): McpServerForm {
  return {
    transport: "stdio",
    name: "",
    command: "",
    args: [],
    url: "",
    auth_kind: "none",
    bearer_set: false,
    headers: [],
    env: [],
  };
}

export function McpEditor({ servers, onChange }: { servers: McpServerForm[]; onChange: (next: McpServerForm[]) => void }) {
  const t = useT();
  const patch = (i: number, next: Partial<McpServerForm>) => onChange(servers.map((s, j) => (j === i ? { ...s, ...next } : s)));
  const patchHeader = (i: number, hi: number, next: Partial<McpHeaderForm>) => {
    const s = servers[i];
    patch(i, { headers: s.headers.map((h, j) => (j === hi ? { ...h, ...next } : h)) });
  };
  const patchEnv = (i: number, ei: number, next: Partial<McpEnvForm>) => {
    const s = servers[i];
    patch(i, { env: s.env.map((e, j) => (j === ei ? { ...e, ...next } : e)) });
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <span className="font-medium">{t("profiles.mcp")}</span>
        <span className="grow" />
        <button type="button" onClick={() => onChange([...servers, emptyMcpServer()])} className="h-7 rounded-lg border border-input px-3 hover:bg-accent">
          {t("profiles.mcpAdd")}
        </button>
      </div>
      {servers.map((s, i) => (
        <div key={i} className="flex flex-col gap-2 border-t border-border pt-3">
          <div className="flex items-center gap-2">
            <Input
              value={s.name}
              aria-label={t("profiles.mcpName")}
              placeholder={t("profiles.mcpName")}
              onChange={(e) => patch(i, { name: e.target.value })}
              className="h-8 font-mono text-xs"
            />
            <button
              type="button"
              aria-label={t("profiles.mcpRemove")}
              onClick={() => onChange(servers.filter((_, j) => j !== i))}
              className="grid h-8 w-8 shrink-0 place-items-center rounded-lg hover:bg-accent"
            >
              <X className="size-4" strokeWidth={2} />
            </button>
          </div>
          <Segmented<McpTransport>
            label={t("profiles.mcpKind")}
            className="self-start"
            value={s.transport}
            onChange={(transport) => patch(i, { transport })}
            options={[
              { value: "stdio", label: <span className="px-2">stdio</span> },
              { value: "http", label: <span className="px-2">HTTP</span> },
              { value: "sse", label: <span className="px-2">SSE</span> },
            ]}
          />
          {s.transport === "stdio" ? (
            <>
              <Input
                value={s.command}
                aria-label={t("profiles.mcpCommand")}
                placeholder={t("profiles.mcpCommand")}
                onChange={(e) => patch(i, { command: e.target.value })}
                className="h-8 font-mono text-xs"
              />
              <ArgsField args={s.args} label={t("profiles.mcpArgs")} onChange={(args) => patch(i, { args })} />
              <div className="mt-1 flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground">{t("profiles.mcpEnv")}</span>
                  <span className="grow" />
                  <button
                    type="button"
                    onClick={() => patch(i, { env: [...s.env, { name: "", secret: true, has_value: false, value: "" }] })}
                    className="h-6 rounded-md border border-input px-2 text-xs hover:bg-accent"
                  >
                    {t("profiles.mcpEnvAdd")}
                  </button>
                </div>
                {s.env.map((entry, ei) => (
                  <div key={ei} className="flex items-center gap-1.5">
                    <Input
                      value={entry.name}
                      aria-label={t("profiles.mcpEnvName")}
                      placeholder={t("profiles.mcpEnvName")}
                      onChange={(e) => patchEnv(i, ei, { name: e.target.value })}
                      className="h-8 w-2/5 font-mono text-xs"
                    />
                    <Input
                      type={entry.secret ? "password" : "text"}
                      autoComplete="off"
                      spellCheck={false}
                      value={entry.value ?? ""}
                      aria-label={t("profiles.mcpEnvValue")}
                      placeholder={entry.secret && entry.has_value ? t("profiles.mcpSecretSavedPlaceholder") : t("profiles.mcpEnvValue")}
                      onChange={(e) => {
                        const val = e.target.value;
                        patchEnv(i, ei, { value: entry.secret && val === "" && entry.has_value ? undefined : val });
                      }}
                      className="h-8 flex-1 font-mono text-xs"
                    />
                    <button
                      type="button"
                      aria-pressed={entry.secret}
                      title={t("profiles.mcpEnvToggleHint")}
                      onClick={() => {
                        if (entry.secret) {
                          // Switching secret -> plain: never carry over hidden keychain state into config.toml
                          patchEnv(i, ei, { secret: false, has_value: false, value: "" });
                        } else {
                          patchEnv(i, ei, { secret: true, has_value: false, value: entry.value ?? "" });
                        }
                      }}
                      className={cn(
                        "flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-xs transition-colors",
                        entry.secret ? "border-input bg-accent/60 text-foreground hover:bg-accent" : "border-input text-muted-foreground hover:bg-accent",
                      )}
                    >
                      {entry.secret ? <Lock className="size-3" strokeWidth={2} /> : <Unlock className="size-3" strokeWidth={2} />}
                      <span>{entry.secret ? t("profiles.mcpEnvSecret") : t("profiles.mcpEnvPlain")}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={t("profiles.mcpEnvRemove")}
                      onClick={() => patch(i, { env: s.env.filter((_, j) => j !== ei) })}
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-lg hover:bg-accent"
                    >
                      <X className="size-3.5" strokeWidth={2} />
                    </button>
                  </div>
                ))}
                {s.env.length > 0 && <p className="text-[11px] text-muted-foreground">{t("profiles.mcpEnvHint")}</p>}
              </div>
            </>
          ) : (
            <>
              <Input
                value={s.url}
                aria-label={t("profiles.mcpUrl")}
                placeholder="https://"
                onChange={(e) => patch(i, { url: e.target.value })}
                className="h-8 font-mono text-xs"
              />
              <div className="mt-1 flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground">{t("profiles.mcpAuth")}</span>
                  <Segmented<McpAuthKind>
                    label={t("profiles.mcpAuth")}
                    value={s.auth_kind}
                    onChange={(auth_kind) => {
                      const next: Partial<McpServerForm> = { auth_kind };
                      if (auth_kind === "headers" && s.headers.length === 0) {
                        next.headers = [{ name: "", has_value: false, value: "" }];
                      }
                      patch(i, next);
                    }}
                    options={[
                      { value: "none", label: <span className="px-2">{t("profiles.mcpAuthNone")}</span> },
                      { value: "bearer", label: <span className="px-2">{t("profiles.mcpAuthBearer")}</span> },
                      { value: "headers", label: <span className="px-2">{t("profiles.mcpAuthHeaders")}</span> },
                    ]}
                  />
                </div>
                {s.auth_kind === "bearer" && (
                  <div className="flex flex-col gap-1.5">
                    {s.bearer_set && s.bearer_value === undefined ? (
                      <div className="flex items-center gap-2">
                        <span className="flex h-8 flex-1 items-center gap-1.5 rounded-lg border border-input bg-muted/40 px-2.5 text-xs text-muted-foreground">
                          <Lock className="size-3.5 shrink-0" strokeWidth={2} />
                          <span>{t("profiles.mcpSecretSaved")}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => patch(i, { bearer_value: "" })}
                          className="h-8 rounded-lg border border-input px-2.5 text-xs hover:bg-accent"
                        >
                          {t("profiles.replace")}
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <Input
                          type="password"
                          autoComplete="off"
                          spellCheck={false}
                          value={s.bearer_value ?? ""}
                          aria-label={t("profiles.mcpAuthBearer")}
                          placeholder={t("profiles.mcpBearerPlaceholder")}
                          onChange={(e) => patch(i, { bearer_value: e.target.value })}
                          className="h-8 flex-1 font-mono text-xs"
                        />
                        {s.bearer_set && (
                          <button
                            type="button"
                            onClick={() => patch(i, { bearer_value: undefined })}
                            className="h-8 shrink-0 rounded-lg border border-input px-2.5 text-xs hover:bg-accent"
                          >
                            {t("profiles.mcpKeepSaved")}
                          </button>
                        )}
                      </div>
                    )}
                    <p className="text-[11px] text-muted-foreground">{t("profiles.mcpKeychainHint")}</p>
                  </div>
                )}
                {s.auth_kind === "headers" && (
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-medium text-muted-foreground">{t("profiles.mcpHeaders")}</span>
                      <span className="grow" />
                      <button
                        type="button"
                        onClick={() => patch(i, { headers: [...s.headers, { name: "", has_value: false, value: "" }] })}
                        className="h-6 rounded-md border border-input px-2 text-xs hover:bg-accent"
                      >
                        {t("profiles.mcpHeaderAdd")}
                      </button>
                    </div>
                    {s.headers.map((header, hi) => (
                      <div key={hi} className="flex items-center gap-1.5">
                        <Input
                          value={header.name}
                          aria-label={t("profiles.mcpHeaderName")}
                          placeholder={t("profiles.mcpHeaderName")}
                          onChange={(e) => patchHeader(i, hi, { name: e.target.value })}
                          className="h-8 w-2/5 font-mono text-xs"
                        />
                        <Input
                          type="password"
                          autoComplete="off"
                          spellCheck={false}
                          value={header.value ?? ""}
                          aria-label={t("profiles.mcpHeaderValue")}
                          placeholder={header.has_value ? t("profiles.mcpSecretSavedPlaceholder") : t("profiles.mcpHeaderValue")}
                          onChange={(e) => {
                            const val = e.target.value;
                            patchHeader(i, hi, { value: val === "" && header.has_value ? undefined : val });
                          }}
                          className="h-8 flex-1 font-mono text-xs"
                        />
                        <button
                          type="button"
                          aria-label={t("profiles.mcpHeaderRemove")}
                          onClick={() => patch(i, { headers: s.headers.filter((_, j) => j !== hi) })}
                          className="grid h-8 w-8 shrink-0 place-items-center rounded-lg hover:bg-accent"
                        >
                          <X className="size-3.5" strokeWidth={2} />
                        </button>
                      </div>
                    ))}
                    <p className="text-[11px] text-muted-foreground">{t("profiles.mcpKeychainHint")}</p>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

/** Another profile of the same agent to continue with when this one's key hits a rate or usage limit */
function FallbackPicker({ agent, self, value, onChange }: { agent: string; self: string; value: string | null; onChange: (v: string | null) => void }) {
  const t = useT();
  const profiles = useStore((s) => s.profiles);

  const NONE = "__none__";
  // Only a key billed by use: moving between subscriptions when one hits its limit is what providers' terms forbid
  const others = profiles.filter((p) => p.agent === agent && p.name !== self && p.uses_key);
  return (
    <div className="flex items-start gap-4">
      <div className="flex grow flex-col gap-1">
        <span id="pf-fallback" className="font-medium">
          {t("profiles.fallback")}
        </span>
        <span className="text-xs leading-relaxed text-muted-foreground">{t("profiles.fallbackHint")}</span>
      </div>
      <Select value={value || NONE} onValueChange={(v) => onChange(v === NONE ? null : v)} disabled={!others.length && !value}>
        <SelectTrigger aria-labelledby="pf-fallback" className="h-8 min-w-40">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper" align="end" sideOffset={6} className={cn("z-[58]")}>
          <SelectItem value={NONE}>{t("profiles.fallbackOff")}</SelectItem>
          {others.map((p) => (
            <SelectItem key={p.name} value={p.name}>
              <ProfileOption profile={p} />
            </SelectItem>
          ))}
          {value && !others.some((p) => p.name === value) && <SelectItem value={value}>{value}</SelectItem>}
        </SelectContent>
      </Select>
    </div>
  );
}

function Field({ label, htmlFor, hint, children }: { label: string; htmlFor?: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={htmlFor} className="font-medium">
        {label}
      </label>
      {children}
      {hint && <span className="text-xs leading-relaxed text-muted-foreground">{hint}</span>}
    </div>
  );
}

function DailyLimitEditor({ name }: { name: string }) {
  const t = useT();
  const saved = useStore((s) => s.profiles.find((p) => p.name === name)?.daily_limit);
  const [tokenText, setTokenText] = useState(saved?.tokens?.toString() ?? "");
  const [costText, setCostText] = useState(saved?.cost?.amount.toString() ?? "");
  const [currencyText, setCurrencyText] = useState(saved?.cost?.currency ?? "USD");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const currency = currencyText.trim().toUpperCase();
  const tokens = tokenText.trim() ? Number(tokenText) : null;
  const amount = costText.trim() ? Number(costText) : null;
  const valid =
    (tokens === null || (Number.isSafeInteger(tokens) && tokens > 0)) &&
    (amount === null || (Number.isFinite(amount) && amount > 0 && /^[A-Z]{3}$/.test(currency)));
  const limit: DailyLimit = { tokens, cost: amount === null ? null : { amount, currency } };
  const changed = tokens !== (saved?.tokens ?? null) || amount !== (saved?.cost?.amount ?? null) || (amount !== null && currency !== saved?.cost?.currency);

  const save = async () => {
    if (!valid) {
      setError(t("profiles.dailyInvalid"));
      return;
    }
    setBusy(true);
    setError("");
    setConfirmed(false);
    try {
      await api.saveDailyLimit(name, limit);
      await useStore.getState().refreshProfiles();
      setConfirmed(true);
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="pf-daily-limit" className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 id="pf-daily-limit" className="font-medium">
          {t("profiles.dailyLimit")}
        </h3>
      </div>
      <div className="grid gap-3 xl:grid-cols-2">
        <Field label={t("profiles.dailyTokens")} htmlFor="pf-daily-tokens">
          <Input
            id="pf-daily-tokens"
            inputMode="numeric"
            value={tokenText}
            onChange={(e) => setTokenText(e.target.value)}
            disabled={busy}
            className="h-8 font-mono text-xs tabular"
          />
        </Field>
        <div className="grid grid-cols-[minmax(0,1fr)_4.75rem] gap-2">
          <Field label={t("profiles.dailyCost")} htmlFor="pf-daily-cost">
            <Input
              id="pf-daily-cost"
              inputMode="decimal"
              value={costText}
              onChange={(e) => setCostText(e.target.value)}
              disabled={busy}
              className="h-8 font-mono text-xs tabular"
            />
          </Field>
          <Field label={t("profiles.dailyCurrency")} htmlFor="pf-daily-currency">
            <Input
              id="pf-daily-currency"
              value={currencyText}
              maxLength={3}
              onChange={(e) => setCurrencyText(e.target.value.toUpperCase())}
              disabled={busy}
              className="h-8 font-mono text-xs"
            />
          </Field>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy || !changed}
          onClick={() => void save()}
          className="flex h-8 items-center gap-1.5 rounded-lg border border-input px-3 hover:bg-accent disabled:opacity-40"
        >
          <Save className="size-3.5" aria-hidden />
          {t("profiles.dailySave")}
        </button>
        {error && changed && (
          <span role="alert" className="text-xs text-error">
            {error}
          </span>
        )}
        {confirmed && !changed && (
          <span role="status" className="text-xs text-muted-foreground">
            {t("profiles.dailySaved")}
          </span>
        )}
      </div>
    </section>
  );
}

interface EditorProps {
  agent: string;
  /** null means a new one */
  name: string | null;
  sessions: number;
  check?: CheckResult;
  onCheck: (name: string, r: CheckResult) => void;
  onSaved: (name: string) => void;
  onDeleted: () => void;
}

/** The variable each built-in agent reads its config directory from (the Rust side knows it for saved profiles) */
const CONFIG_DIR_ENV: Record<string, string> = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", opencode: "XDG_CONFIG_HOME" };
/** Example paths shown in the empty command and config directory fields (paths, so not translated) */
const COMMAND_EXAMPLE: Record<string, string> = { claude: "~/bin/claude-agent-acp", codex: "~/bin/codex-acp", opencode: "~/.opencode/bin/opencode" };
const CONFIG_DIR_EXAMPLE: Record<string, string> = { claude: "~/.claude-work", codex: "~/.codex-work", opencode: "~/.config-work" };

function Editor({ agent, name, sessions, check, onCheck, onSaved, onDeleted }: EditorProps) {
  const t = useT();
  const refreshProfiles = useStore((s) => s.refreshProfiles);
  const [detail, setDetail] = useState<ProfileDetail | null>(null);
  const [form, setForm] = useState<ProfileForm>({
    name: "",
    agent,
    label: null,
    auth: KEY_VAR[agent] ? "api" : "login",
    base_url: null,
    isolate: true,
    config_dir: null,
    command: null,
    mcp: [],
    fallback: null,
    model: null,
    provider: null,
  });
  const [key, setKey] = useState<string | null>(name ? null : "");
  const providers = useProviders(agent);
  const provider = (form.auth === "custom" && providers.find((p) => p.id === form.provider)) || null;
  const providerModels = useProviderModels(provider, key, name && detail?.form.provider === form.provider ? name : null);
  const [busy, setBusy] = useState<"save" | "check" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const load = async (n: string) => {
    const d = await api.profileDetail(n);
    setDetail(d);
    setForm(d.form);
  };
  useEffect(() => {
    if (name) void load(name).catch((e) => setError(String(e)));
  }, [name]);

  if (name && !detail) return error ? <p className="p-6 text-xs text-error">{error}</p> : null;
  const supported = detail?.supported ?? (KEY_VAR[agent] ? AUTH_ORDER : ["login"]);
  const needsKey = form.auth !== "login";
  const codexCustom = agent === "codex" && form.auth === "custom";
  const configDirEnv = detail?.config_dir_env ?? CONFIG_DIR_ENV[agent];
  const ownDir = !!form.config_dir?.trim();
  const dirty = !detail || JSON.stringify(form) !== JSON.stringify(detail.form) || !!key;
  const set = (patch: Partial<ProfileForm>) => setForm((f) => ({ ...f, ...patch }));

  const save = async () => {
    setBusy("save");
    setError(null);
    try {
      await api.saveProfile({ ...form, isolate: !ownDir && (codexCustom || form.isolate) }, name);
      if (needsKey && key) await api.setProfileKey(form.name, key);
      await refreshProfiles();
      setKey(null);
      onSaved(form.name);
      await load(form.name);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };
  const runCheck = async () => {
    if (!name) return;
    setBusy("check");
    try {
      onCheck(name, await api.checkProfile(name));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    if (!name) return;
    setBusy("delete");
    try {
      await api.deleteProfile(name);
      await refreshProfiles();
      onDeleted();
    } catch (e) {
      setError(String(e));
      setBusy(null);
    }
  };

  const mismatch =
    check?.ok && check.reported_model && check.configured_model && !check.reported_model.toLowerCase().includes(check.configured_model.toLowerCase());

  return (
    <div className="mx-auto flex max-w-[640px] flex-col gap-6 px-6 py-8">
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold">{name === undefined || name === null ? t("profiles.newProfile") : name === agent ? agentName(agent) : name}</h2>
      </div>

      {name && ((supportsQuota(agent) && form.auth === "login") || (provider?.usage && detail?.form.provider === provider.id)) && (
        <QuotaSection key={name} profile={name} />
      )}

      <div className="grid grid-cols-2 gap-4">
        <Field label={t("profiles.name")} htmlFor="pf-name">
          <Input
            id="pf-name"
            value={form.name}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => set({ name: e.target.value })}
            className="h-8 font-mono text-xs"
            autoFocus={!name}
          />
        </Field>
        <Field label={t("profiles.displayName")} htmlFor="pf-label">
          <Input id="pf-label" value={form.label ?? ""} onChange={(e) => set({ label: e.target.value || null })} className="h-8 text-sm" />
        </Field>
      </div>

      {supported.length > 1 && (
        <div className="flex flex-col gap-1.5">
          <span className="font-medium">{t("profiles.auth")}</span>
          <Segmented<AuthKind>
            label={t("profiles.auth")}
            className="self-start"
            value={form.auth}
            onChange={(auth) => set({ auth })}
            options={AUTH_ORDER.filter((a) => supported.includes(a)).map((a) => ({ value: a, label: <span className="px-2">{t(AUTH_LABEL[a])}</span> }))}
          />
        </div>
      )}

      {needsKey && (
        <div className="flex flex-col gap-4">
          {form.auth === "custom" && providers.length > 0 && (
            <ProviderChoice
              providers={providers}
              value={provider?.id ?? null}
              onPick={(p) => {
                const family = providerFamily(agent);
                set(p && family ? { provider: p.id, base_url: p.endpoints[family] ?? null } : { provider: null });
              }}
            />
          )}
          {form.auth === "custom" && (
            <Field label={t("profiles.baseUrl")} htmlFor="pf-base">
              <Input
                id="pf-base"
                value={form.base_url ?? ""}
                placeholder="https://"
                readOnly={!!provider}
                onChange={(e) => set({ base_url: e.target.value || null })}
                className="h-8 font-mono text-xs"
              />
            </Field>
          )}
          <Field label={t("profiles.key")} htmlFor="pf-key">
            {key === null && detail?.key_set && detail.form.auth === form.auth ? (
              <div className="flex gap-2">
                <Input id="pf-key" readOnly value={`••••••••••••${detail.key_tail ?? ""}`} className="h-8 grow font-mono text-xs" />
                <button type="button" onClick={() => setKey("")} className="h-8 shrink-0 rounded-lg border border-input px-3 hover:bg-accent">
                  {t("profiles.replace")}
                </button>
              </div>
            ) : (
              <Input
                id="pf-key"
                type="password"
                autoComplete="off"
                value={key ?? ""}
                placeholder={provider?.key?.prefix ? `${provider.key.prefix}…` : detail?.key_set ? t("profiles.newKey") : t("profiles.pasteKey")}
                onChange={(e) => setKey(e.target.value)}
                className="h-8 font-mono text-xs"
              />
            )}
          </Field>
          {provider && <ProviderKeyLink provider={provider} />}
        </div>
      )}

      {supported.length > 1 && (
        <Field label={t("profiles.model")} htmlFor="pf-model">
          <Input
            id="pf-model"
            value={form.model ?? ""}
            placeholder={t("profiles.modelPlaceholder")}
            onChange={(e) => set({ model: e.target.value || null })}
            className="h-8 font-mono text-xs"
            // The provider's models are offered as the name is typed
            list={providerModels.models?.length ? "pf-model-list" : undefined}
          />
          {providerModels.models && (
            <datalist id="pf-model-list">
              {providerModels.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name ?? m.id}
                </option>
              ))}
            </datalist>
          )}
          {provider?.models && (
            <span className="text-xs text-muted-foreground">
              {providerModels.error
                ? t("profiles.providerModelsFailed", { error: providerModels.error })
                : providerModels.models
                  ? t("profiles.providerModels", { count: providerModels.models.length, provider: provider.name })
                  : t("profiles.providerModelsNeedKey")}
            </span>
          )}
        </Field>
      )}

      <Field label={t("profiles.command")} htmlFor="pf-command">
        <Input
          id="pf-command"
          value={form.command ?? ""}
          placeholder={COMMAND_EXAMPLE[agent]}
          onChange={(e) => set({ command: e.target.value || null })}
          className="h-8 font-mono text-xs"
        />
      </Field>

      {configDirEnv && (
        <Field label={t("profiles.configDir")} htmlFor="pf-configdir">
          <Input
            id="pf-configdir"
            value={form.config_dir ?? ""}
            placeholder={CONFIG_DIR_EXAMPLE[agent]}
            onChange={(e) => set({ config_dir: e.target.value || null })}
            className="h-8 font-mono text-xs"
          />
        </Field>
      )}

      <div className="flex items-start gap-4">
        <div className="flex grow flex-col gap-1">
          <label htmlFor="pf-iso" className="font-medium">
            {t("profiles.isolate")}
          </label>
        </div>
        <Switch
          id="pf-iso"
          checked={!ownDir && (codexCustom || form.isolate)}
          disabled={codexCustom || ownDir}
          onCheckedChange={(isolate) => set({ isolate })}
        />
      </div>

      <FallbackPicker agent={agent} self={name ?? form.name} value={form.fallback ?? null} onChange={(fallback) => set({ fallback })} />
      {name && <DailyLimitEditor key={name} name={name} />}

      <McpEditor servers={form.mcp} onChange={(mcp) => set({ mcp })} />

      {name && (
        <section aria-labelledby="pf-check" className="flex flex-col gap-3 nested-surface-4 border">
          <div className="flex items-center gap-2">
            <h3 id="pf-check" className="font-medium">
              {t("profiles.checkTitle")}
            </h3>
            <span className="text-xs text-muted-foreground">{t("profiles.checkDetail")}</span>
            <span className="grow" />
            {check && (
              <span className="text-xs text-muted-foreground">
                {t("profiles.checkLast", {
                  time: new Date(check.at * 1000).toLocaleTimeString(currentLang(), { hour: "2-digit", minute: "2-digit" }),
                })}
              </span>
            )}
            <button
              type="button"
              disabled={busy !== null || dirty}
              title={dirty ? t("profiles.saveFirst") : undefined}
              onClick={() => void runCheck()}
              className="h-7 rounded-lg border border-input px-3 hover:bg-accent disabled:opacity-40"
            >
              {busy === "check" ? t("profiles.checking") : t("profiles.test")}
            </button>
          </div>
          {check && (
            <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-xs">
              {(check.ok
                ? ([
                    ["profiles.checkReportedModel", check.reported_model ?? t("profiles.checkNotReported")],
                    ["profiles.checkConfiguredModel", check.configured_model ?? "—"],
                    ["profiles.checkFirstText", check.first_text_ms !== null ? seconds(check.first_text_ms) : "—"],
                    ["profiles.checkTotal", seconds(check.total_ms)],
                    ["profiles.checkReply", check.reply],
                  ] as [MessageKey, string][])
                : ([["profiles.checkError", check.error ?? t("profiles.unknown")]] as [MessageKey, string][])
              ).map(([k, v]) => (
                <div key={k} className={cn("flex flex-col gap-0.5", (k === "profiles.checkReply" || k === "profiles.checkError") && "col-span-2")}>
                  <dt className="text-muted-foreground">{t(k)}</dt>
                  <dd className={cn("font-mono break-all", k === "profiles.checkError" && "whitespace-pre-wrap text-error")}>{v}</dd>
                </div>
              ))}
            </dl>
          )}
          {mismatch && (
            <div role="alert" className="flex gap-2 rounded-lg bg-permission/10 p-3 text-xs">
              <TriangleAlert className="size-4 shrink-0 text-permission" aria-hidden />
              <div className="flex flex-col gap-1">
                <span className="font-medium">{t("profiles.mismatchTitle")}</span>
                <span className="leading-relaxed text-muted-foreground">{t("profiles.mismatchDetail")}</span>
              </div>
            </div>
          )}
        </section>
      )}

      {error && <p className="text-xs whitespace-pre-wrap text-error">{error}</p>}

      <div className="flex items-center gap-2">
        {name &&
          (confirmDelete ? (
            <button type="button" disabled={busy !== null} onClick={() => void remove()} className="h-8 rounded-lg px-3 text-error hover:bg-error/10">
              {t("profiles.deleteConfirm", { count: sessions })}
            </button>
          ) : (
            <button type="button" onClick={() => setConfirmDelete(true)} className="h-8 rounded-lg px-3 text-error hover:bg-error/10">
              {t("profiles.delete")}
            </button>
          ))}
        <span className="grow" />
        <button
          type="button"
          disabled={busy !== null || !dirty || !form.name}
          onClick={() => void save()}
          className="h-8 rounded-lg bg-primary px-4 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
        >
          {busy === "save" ? t("profiles.saving") : t("profiles.save")}
        </button>
      </div>
    </div>
  );
}
