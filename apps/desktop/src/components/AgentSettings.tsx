// How an agent starts, on the profiles screen: its version and the ACP Registry's, another launch command, and an agent
// added by hand. Built-in agents can be updated or started another way, then reset; others can also be removed.
import { ArrowUpCircle, RotateCcw, Save, Trash2 } from "lucide-react";
import { useState } from "react";

import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { AgentInfo, AgentLaunch } from "@/lib/types";
import { useStore } from "@/state/store";
import { Spinner } from "./icons";

/** Whether the ACP Registry has another version than the one the agent runs */
export function hasUpdate(a: AgentInfo): boolean {
  return a.latest !== null && a.latest !== a.version;
}

/** One argument per line */
export function parseArgs(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** `KEY=value` per line; a line without `=` is returned as an error */
export function parseEnv(text: string): { env: Record<string, string>; bad: string | null } {
  const env: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf("=");
    if (at <= 0) return { env, bad: line };
    env[line.slice(0, at).trim()] = line.slice(at + 1);
  }
  return { env, bad: null };
}

const envText = (env: Record<string, string>) =>
  Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

const FIELD = "font-mono text-xs";

/** Command, arguments and environment variables */
function LaunchFields({
  command,
  args,
  env,
  onCommand,
  onArgs,
  onEnv,
}: {
  command: string;
  args: string;
  env: string;
  onCommand: (v: string) => void;
  onArgs: (v: string) => void;
  onEnv: (v: string) => void;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-3">
      <label className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">{t("profiles.agentCommand")}</span>
        <Input value={command} onChange={(e) => onCommand(e.target.value)} spellCheck={false} className={FIELD} />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">{t("profiles.agentArgs")}</span>
        <Textarea value={args} onChange={(e) => onArgs(e.target.value)} spellCheck={false} rows={3} className={FIELD} />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">{t("profiles.agentEnv")}</span>
        <Textarea value={env} onChange={(e) => onEnv(e.target.value)} spellCheck={false} rows={2} placeholder="KEY=value" className={FIELD} />
      </label>
    </div>
  );
}

const BUTTON = "flex h-7 items-center gap-1.5 rounded-lg border border-input px-2.5 text-xs hover:bg-accent disabled:opacity-40";
const QUIET = "flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40";

/** An agent's version and launch, under its default profile */
export function AgentSettings({ agent, onChanged, onRemoved }: { agent: AgentInfo; onChanged: () => Promise<void>; onRemoved: () => void }) {
  const t = useT();
  const [command, setCommand] = useState(agent.command);
  const [args, setArgs] = useState(agent.args.join("\n"));
  const [env, setEnv] = useState(envText(agent.env));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const edited = command !== agent.command || args !== agent.args.join("\n") || env !== envText(agent.env);

  const run = async (what: string, f: () => Promise<void>, after?: () => void) => {
    setBusy(what);
    setError("");
    try {
      await f();
      await useStore.getState().refreshProfiles();
      if (after) after();
      else await onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const save = () => {
    const parsed = parseEnv(env);
    if (parsed.bad !== null) {
      setError(t("profiles.agentEnvInvalid", { line: parsed.bad }));
      return;
    }
    void run("save", () => api.saveAgent(agent.id, { command, args: parseArgs(args), env: parsed.env }));
  };

  return (
    <section aria-labelledby="pf-agent-launch" className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <h3 id="pf-agent-launch" className="font-medium">
            {t("profiles.agentLaunch")}
          </h3>
          <span className="font-mono text-xs text-muted-foreground tabular">{agent.version ?? "—"}</span>
          <span className="grow" />
          {busy && <Spinner className="size-3.5 text-muted-foreground" aria-hidden />}
          {hasUpdate(agent) && (
            <button type="button" disabled={!!busy} onClick={() => void run("update", () => api.updateAgent(agent.id))} className={BUTTON}>
              <ArrowUpCircle className="size-3.5" aria-hidden />
              {t("profiles.registryUpdate", { version: agent.latest ?? "" })}
            </button>
          )}
          {agent.changed && (
            <button type="button" disabled={!!busy} onClick={() => void run("reset", () => api.resetAgent(agent.id))} className={QUIET}>
              <RotateCcw className="size-3.5" aria-hidden />
              {t("profiles.agentReset")}
            </button>
          )}
          {agent.kind !== "built_in" && (
            <button
              type="button"
              disabled={!!busy || agent.used_by.length > 0}
              title={agent.used_by.length > 0 ? t("profiles.agentInUse", { profiles: agent.used_by.join(", ") }) : undefined}
              onClick={() => void run("remove", () => api.removeRegistryAgent(agent.id), onRemoved)}
              className={QUIET}
            >
              <Trash2 className="size-3.5" aria-hidden />
              {t("profiles.registryRemove")}
            </button>
          )}
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {agent.kind === "built_in" ? t("profiles.agentLaunchBuiltIn") : t("profiles.agentLaunchHint")}
        </p>
      </div>
      <LaunchFields command={command} args={args} env={env} onCommand={setCommand} onArgs={setArgs} onEnv={setEnv} />
      <div className="flex items-center gap-2">
        <button type="button" disabled={!edited || !command.trim() || !!busy} onClick={save} className={BUTTON}>
          <Save className="size-3.5" aria-hidden />
          {t("profiles.agentSave")}
        </button>
        {error && <p className="m-0 text-xs whitespace-pre-wrap text-error">{error}</p>}
      </div>
    </section>
  );
}

/** An agent that is not in the ACP Registry, added by its command */
export function CustomAgentForm({ onAdded, onCancel }: { onAdded: (id: string) => void; onCancel: () => void }) {
  const t = useT();
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [env, setEnv] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const taken = useStore((s) => s.profiles.some((p) => p.agent === id.trim()));
  const validId = /^[a-z0-9][a-z0-9._-]*$/.test(id.trim());

  const add = async () => {
    const parsed = parseEnv(env);
    if (parsed.bad !== null) {
      setError(t("profiles.agentEnvInvalid", { line: parsed.bad }));
      return;
    }
    const launch: AgentLaunch = { name: name.trim() || null, command, args: parseArgs(args), env: parsed.env };
    setBusy(true);
    setError("");
    try {
      await api.saveAgent(id.trim(), launch);
      await useStore.getState().refreshProfiles();
      onAdded(id.trim());
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="pf-custom-agent" className="flex flex-col gap-3 border-b px-4 py-4">
      <div className="flex flex-col gap-1">
        <h2 id="pf-custom-agent" className="font-medium">
          {t("profiles.customAgent")}
        </h2>
        <p className="text-xs leading-relaxed text-muted-foreground">{t("profiles.customAgentHint")}</p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">{t("profiles.agentId")}</span>
          <Input value={id} onChange={(e) => setId(e.target.value)} spellCheck={false} placeholder="my-agent" className={FIELD} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">{t("profiles.agentName")}</span>
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
      </div>
      {id.trim() && (!validId || taken) && <p className="m-0 text-xs text-error">{taken ? t("profiles.agentIdTaken") : t("profiles.agentIdInvalid")}</p>}
      <LaunchFields command={command} args={args} env={env} onCommand={setCommand} onArgs={setArgs} onEnv={setEnv} />
      <div className="flex items-center gap-2">
        <button type="button" disabled={busy || !validId || taken || !command.trim()} onClick={() => void add()} className={BUTTON}>
          {busy ? <Spinner className="size-3.5" aria-hidden /> : <Save className="size-3.5" aria-hidden />}
          {t("profiles.registryAdd")}
        </button>
        <button type="button" onClick={onCancel} className={QUIET}>
          {t("common.cancel")}
        </button>
        {error && <p className="m-0 text-xs whitespace-pre-wrap text-error">{error}</p>}
      </div>
    </section>
  );
}
