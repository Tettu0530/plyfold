/** Look of the selects (shadcn SelectTrigger) among the input's controls. Overrides the default height and background to make them 24px */
export const CHIP_TRIGGER =
  "h-6 data-[size=default]:h-6 gap-1 rounded-md border-0 bg-transparent px-1.5 py-0 text-xs shadow-none hover:bg-accent dark:bg-transparent dark:hover:bg-accent data-[state=open]:bg-accent [&>svg:last-child]:hidden";

export const COMPOSER_PRIMARY_BUTTON =
  "flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40";

export const COMPOSER_TEXT_METRICS = "py-1 text-sm leading-[22px]";
export const COMPOSER_TEXT_WRAP = "wrap-anywhere whitespace-pre-wrap";
/** What can be named with @. Sessions and profiles are both an agent that gets work */
export type MentionKind = "agent" | "computer" | "skill" | "file";

// The outline is a ring, which takes no room, so a block fits behind typed text too
const BLOCK = "rounded-sm py-0.5 ring-1 ring-inset";
/** Something named with @: a tinted block, in the color of its kind */
export const MENTION: Record<MentionKind, string> = {
  agent: `${BLOCK} bg-mention-agent/12 text-mention-agent ring-mention-agent/35`,
  computer: `${BLOCK} bg-mention-computer/12 text-mention-computer ring-mention-computer/35`,
  skill: `${BLOCK} bg-mention-skill/12 text-mention-skill ring-mention-skill/35`,
  file: `${BLOCK} bg-command/12 text-command ring-command/35`,
};
