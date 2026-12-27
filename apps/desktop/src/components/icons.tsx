import { plainOf } from "@/lib/computerMark";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";

import { AgentLogo, builtInAgentName } from "./agentLogo";

export { Spinner } from "./agentLogo";
export { isDangerMode, ModeIcon, modeLabel } from "./modes";
export { STATUS, StatusIcon, statusLabelKey, taskOutcomePresentation } from "./status";

/** The agent's display name: built-in ones by name, ones added from the ACP Registry by the name they came with */
export function agentName(agent: string): string {
  return builtInAgentName(agent) ?? useStore.getState().profiles.find((p) => p.agent === agent && p.agent_name)?.agent_name ?? agent;
}

/** A profile's name for pickers: a default profile is named by its agent ("Claude Code"), not "default" */
export function profileTitle(p: { name: string; agent: string; label: string }): string {
  const name = plainOf(p.name);
  return name === p.agent ? agentName(p.agent) : p.label || name;
}

/** The name of the profile a session runs on */
export function profileOf(r: { profile: string; agent: string }): string {
  const name = plainOf(r.profile);
  return name === r.agent ? agentName(r.agent) : name;
}

/** A profile as one picker row: its agent's logo and its name */
export function ProfileOption({ profile, className }: { profile: { name: string; agent: string; label: string }; className?: string }) {
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
      <ProviderLogo agent={profile.agent} className="size-3 shrink-0 text-muted-foreground" />
      <span className="truncate">{profileTitle(profile)}</span>
    </span>
  );
}

/** An agent's logo, with the icon an agent added from the ACP Registry came with */
export function ProviderLogo({ agent, className }: { agent: string; className?: string }) {
  const icon = useStore((s) => s.profiles.find((p) => p.agent === agent && p.agent_icon)?.agent_icon ?? null);
  return <AgentLogo agent={agent} icon={icon} className={className} />;
}
