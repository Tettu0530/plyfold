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

/** GitHub's mark (Simple Icons, CC0) */
export function GithubLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={cn("size-3.5", className)} aria-hidden>
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}
