// "@Codex" in a message, the "@" drawn as a logo. The "@" keeps its place in the text, so the layer behind the input
// stays lined up with what is typed, and copying still gives "@Codex". No store here: the phone's page draws it too
import { cn } from "@/lib/utils";
import { SESSION_MENTION } from "./chip";

/** `logo`: none for a profile that is gone. `typed`: over the input, where the width of the text must not change */
export function ProfileToken({ logo, text, typed = false }: { logo?: (className: string) => React.ReactNode; text: string; typed?: boolean }) {
  if (!logo) {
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
          {logo(typed ? "size-[11px]" : "size-3")}
        </span>
      </span>
      <span className="underline decoration-muted-foreground underline-offset-2">{text.slice(1)}</span>
    </span>
  );
}
