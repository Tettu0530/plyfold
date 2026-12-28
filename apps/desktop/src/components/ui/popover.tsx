import * as React from "react";
import { cn } from "@/lib/utils";
import { Popover as PopoverPrimitive } from "radix-ui";

function Popover({ ...props }: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

function PopoverTrigger({ ...props }: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

const INSETS = { compact: "nested-surface-1.5", normal: "nested-surface-3", spacious: "nested-surface-4" } as const;

function PopoverContent({
  className,
  align = "center",
  sideOffset = 4,
  inset = "spacious",
  collisionPadding = 8,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> & { inset?: keyof typeof INSETS }) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        data-slot="popover-content"
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "z-50 w-72 origin-(--radix-popover-content-transform-origin) border bg-popover text-popover-foreground shadow-md outline-hidden",
          INSETS[inset],
          className,
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}

/**
 * A popover that holds more than one thing: never taller than the room it has, and only its `PopoverList` scrolls. Where
 * less than 16rem is left it does not shrink further but opens on the other side, which then has more
 */
const POPOVER_FIT = "flex max-h-[max(16rem,var(--radix-popover-content-available-height))] flex-col overflow-y-auto";

/**
 * The part of a popover that scrolls. It gives up height first, so the heading, the search field and the buttons around
 * it stay where they are. Everything between it and the popover needs `min-h-0`, and what must not shrink `shrink-0`
 */
function PopoverList({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="popover-list" className={cn("min-h-0 overflow-y-auto overscroll-contain", className)} {...props} />;
}

function PopoverAnchor({ ...props }: React.ComponentProps<typeof PopoverPrimitive.Anchor>) {
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} />;
}

function PopoverHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="popover-header" className={cn("flex flex-col gap-1 text-sm", className)} {...props} />;
}

function PopoverTitle({ className, ...props }: React.ComponentProps<"h2">) {
  return <div data-slot="popover-title" className={cn("font-medium", className)} {...props} />;
}

function PopoverDescription({ className, ...props }: React.ComponentProps<"p">) {
  return <p data-slot="popover-description" className={cn("text-muted-foreground", className)} {...props} />;
}

export { POPOVER_FIT, Popover, PopoverTrigger, PopoverContent, PopoverList, PopoverAnchor, PopoverHeader, PopoverTitle, PopoverDescription };
