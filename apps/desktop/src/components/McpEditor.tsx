import { Lock, Unlock, X } from "lucide-react";
import { useEffect, useState } from "react";

import { Input } from "@/components/ui/input";
import { useT } from "@/i18n";
import type { McpAuthKind, McpEnvForm, McpHeaderForm, McpServerForm, McpTransport } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Segmented } from "./Segmented";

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

/** The list of MCP servers, used both for one profile (Profiles) and for every profile (Settings → Connections) */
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
