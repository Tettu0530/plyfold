// "@Codex" in a message, the "@" drawn as the logo of the profile's agent. The "@" keeps its place in the text, so the
// layer behind the input stays lined up with what is typed, and copying still gives "@Codex".
import { recipientMentions, recipientProfile, type SessionRecipient } from "@/lib/sessionAddress";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { ProviderLogo } from "../icons";
import { SESSION_MENTION } from "./chip";

/** `typed`: over the input, where the width of the text must not change */
export function ProfileMention({ name, text, typed = false }: { name: string; text: string; typed?: boolean }) {
  // None once the profile is removed: the "@" is shown as it is
  const agent = useStore((s) => s.profiles.find((p) => p.name === name)?.agent);
  return (
    <span data-profile-mention className={SESSION_MENTION}>
      {agent ? (
        <>
          <span className={cn("relative", !typed && "mr-0.5")}>
            <span className="text-transparent">{text.slice(0, 1)}</span>
            <span aria-hidden className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <ProviderLogo agent={agent} className="size-3" />
            </span>
          </span>
          {text.slice(1)}
        </>
      ) : (
        text
      )}
    </span>
  );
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
