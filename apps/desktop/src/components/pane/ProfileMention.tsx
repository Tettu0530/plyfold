// "@Codex" in a message, with the logo of the profile's agent
import { Monitor } from "lucide-react";

import { computerOf } from "@/lib/computerMark";
import { useLinks, useProfilesOf } from "@/state/store/links";
import { computerAddress, recipientMentions, recipientProfile, type SessionRecipient } from "@/lib/sessionAddress";
import { ProviderLogo } from "../icons";
import { ProfileToken } from "./ProfileToken";

/** `typed`: over the input, where the width of the text must not change */
export function ProfileMention({ name, text, typed = false }: { name: string; text: string; typed?: boolean }) {
  // None once the profile is removed: the "@" is shown as it is
  const computer = useLinks((l) => l.computers.find((c) => c.id === computerOf(name))?.name);
  const agent = useProfilesOf(name).find((p) => p.name === name)?.agent;
  // Only the computer was named
  if (computer && text === `@${computerAddress(computer)}`)
    return <ProfileToken logo={(size) => <Monitor className={size} aria-hidden />} text={text} typed={typed} />;
  return <ProfileToken logo={agent ? (size) => <ProviderLogo agent={agent} className={size} /> : undefined} text={text} typed={typed} />;
}

/** A message with the profiles it names marked */
export function ProfileText({ text, profiles }: { text: string; profiles: readonly SessionRecipient[] }) {
  const tokens = recipientMentions(text, profiles)?.tokens ?? [];
  return (
    <>
      {tokens.map((token, i) => (
        <span key={token.start}>
          {text.slice(tokens[i - 1]?.end ?? 0, token.start)}
          <ProfileMention name={recipientProfile(token) ?? ""} text={text.slice(token.start, token.end)} />
        </span>
      ))}
      {text.slice(tokens[tokens.length - 1]?.end ?? 0)}
    </>
  );
}
