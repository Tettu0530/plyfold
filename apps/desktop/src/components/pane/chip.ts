/** Look of the selects (shadcn SelectTrigger) among the input's controls. Overrides the default height and background to make them 24px */
export const CHIP_TRIGGER =
  "h-6 data-[size=default]:h-6 gap-1 rounded-md border-0 bg-transparent px-1.5 py-0 text-xs shadow-none hover:bg-accent dark:bg-transparent dark:hover:bg-accent data-[state=open]:bg-accent [&>svg:last-child]:hidden";

export const COMPOSER_PRIMARY_BUTTON =
  "flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40";

export const COMPOSER_TEXT_METRICS = "py-1 text-sm leading-5";
export const COMPOSER_TEXT_WRAP = "wrap-anywhere whitespace-pre-wrap";
/** Something named with @: a tinted block. The outline is a ring, which takes no room, so it fits behind typed text too */
export const MENTION = "rounded-sm bg-command/15 py-px text-command ring-1 ring-command/35 ring-inset";
