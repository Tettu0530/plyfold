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
  if (!agent) {
    return (
      <span data-profile-mention className={SESSION_MENTION}>
        {text}
      </span>
    );
  }
  return (
    // Over the input the room for the logo is taken from the left: the margin and the padding cancel out
    <span data-profile-mention className={cn(SESSION_MENTION, "no-underline", typed ? "-ml-0.5 pl-0.5" : "px-0.5")}>
      <span className={cn("relative", !typed && "mr-1")}>
        <span className="text-transparent">{text.slice(0, 1)}</span>
        <span aria-hidden className={cn("pointer-events-none absolute inset-y-0 flex items-center", typed ? "-left-0.5" : "left-0")}>
          <ProviderLogo agent={agent} className={typed ? "size-[11px]" : "size-3"} />
        </span>
      </span>
      <span className="underline decoration-muted-foreground underline-offset-2">{text.slice(1)}</span>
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
