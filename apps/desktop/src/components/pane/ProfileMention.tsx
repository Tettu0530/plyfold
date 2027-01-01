// "@Codex" in a message, with the logo of the profile's agent, and "@Fix-login", with that of the session's
import { MessageSquare, Monitor } from "lucide-react";

import { computerOf } from "@/lib/computerMark";
import { useLinks, useProfilesOf } from "@/state/store/links";
import { useStore } from "@/state/store";
import { computerAddress, recipientMentions, recipientProfile, type SessionRecipient } from "@/lib/sessionAddress";
import { ProviderLogo } from "../icons";
import { MarkedParts, MentionChip } from "./MentionChip";

/** `typed`: over the input, where the width of the text must not change */
export function ProfileMention({ name, text, typed = false }: { name: string; text: string; typed?: boolean }) {
  // None once the profile is removed: the "@" is shown as it is
  const computer = useLinks((l) => l.computers.find((c) => c.id === computerOf(name))?.name);
  const agent = useProfilesOf(name).find((p) => p.name === name)?.agent;
  // Only the computer was named
  if (computer && text === `@${computerAddress(computer)}`)
    return <MentionChip kind="computer" icon={(size) => <Monitor className={size} aria-hidden />} text={text} typed={typed} />;
  return <MentionChip kind="agent" icon={agent ? (size) => <ProviderLogo agent={agent} className={size} /> : undefined} text={text} typed={typed} />;
}

/** What stands for a session in front of its name: the logo of its agent */
export const sessionIcon = (agent: string | undefined) => (size: string) =>
  agent ? <ProviderLogo agent={agent} className={size} /> : <MessageSquare className={size} aria-hidden />;

export function SessionChip({ id, text, typed = false }: { id: string; text: string; typed?: boolean }) {
  const agent = useStore((s) => s.records[id]?.agent);
  return <MentionChip kind="agent" icon={sessionIcon(agent)} text={text} typed={typed} />;
}

/** A message with the profiles it names marked */
export function ProfileText({ text, profiles }: { text: string; profiles: readonly SessionRecipient[] }) {
  const tokens = recipientMentions(text, profiles)?.tokens ?? [];
  return (
    <MarkedParts
      text={text}
      marks={tokens.map((token) => ({ ...token, node: <ProfileMention name={recipientProfile(token) ?? ""} text={text.slice(token.start, token.end)} /> }))}
    />
  );
}
