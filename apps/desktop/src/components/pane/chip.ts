/** Look of the selects (shadcn SelectTrigger) in the single row above the input. Overrides the default height and background to make them 24px */
export const CHIP_TRIGGER =
  "h-6 data-[size=default]:h-6 gap-1 rounded-md border-0 bg-transparent px-1.5 py-0 text-xs shadow-none hover:bg-accent dark:bg-transparent dark:hover:bg-accent data-[state=open]:bg-accent [&>svg:last-child]:hidden";

export const COMPOSER_PRIMARY_BUTTON =
  "flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40";

// A single 20px line plus 4px padding above and below matches the 28px buttons.
export const COMPOSER_TEXT_METRICS = "py-1 text-sm leading-5";
export const COMPOSER_TEXT_WRAP = "wrap-anywhere whitespace-pre-wrap";
export const SESSION_MENTION = "rounded-sm bg-accent text-accent-foreground underline decoration-muted-foreground underline-offset-2";
