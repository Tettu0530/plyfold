// "@Codex" in a message, with the logo of the profile's agent
import { useProfilesOf } from "@/state/store/links";
import { recipientMentions, recipientProfile, type SessionRecipient } from "@/lib/sessionAddress";
import { ProviderLogo } from "../icons";
import { ProfileToken } from "./ProfileToken";

/** `typed`: over the input, where the width of the text must not change */
export function ProfileMention({ name, text, typed = false }: { name: string; text: string; typed?: boolean }) {
  // None once the profile is removed: the "@" is shown as it is
  const agent = useProfilesOf(name).find((p) => p.name === name)?.agent;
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
