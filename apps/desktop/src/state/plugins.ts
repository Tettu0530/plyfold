// Plugin slash commands for the composer. Plyfold reads plugin files in Rust; the window only asks for the commands a
// session can use and for the prompt one expands to (see docs/plugins.md)
import { useEffect, useState } from "react";
import { create } from "zustand";
import { api } from "@/lib/api";
import type { SlashCommand } from "@/lib/types";

const EMPTY: SlashCommand[] = [];

/** Bumped when plugins are reloaded or approved, so open composers read their commands again */
export const usePluginsVersion = create<{ n: number; bump: () => void }>((set) => ({ n: 0, bump: () => set((s) => ({ n: s.n + 1 })) }));

/** The slash commands the session's plugins add (none for a scope that is not a session) */
export function usePluginCommands(scope: string): SlashCommand[] {
  const n = usePluginsVersion((s) => s.n);
  const [commands, setCommands] = useState<SlashCommand[]>(EMPTY);
  useEffect(() => {
    let live = true;
    api
      .pluginCommands(scope)
      .then((c) => live && setCommands(c.length ? c : EMPTY))
      .catch(() => live && setCommands(EMPTY));
    return () => {
      live = false;
    };
  }, [scope, n]);
  return commands;
}

/** The agent's commands, then the plugins' whose names the agent does not use */
export function mergeCommands(agent: SlashCommand[], plugin: SlashCommand[]): SlashCommand[] {
  if (!plugin.length) return agent;
  const names = new Set(agent.map((c) => c.name));
  const extra = plugin.filter((c) => !names.has(c.name));
  return extra.length ? [...agent, ...extra] : agent;
}

/** `/name rest` at the start of a message, when name is a plugin command: the name and the rest */
export function pluginCommandAt(text: string, commands: SlashCommand[]): { name: string; args: string } | null {
  const m = /^\/([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  const command = commands.find((c) => c.name === m[1]);
  return command?.plugin ? { name: command.name, args: m[2] ?? "" } : null;
}
