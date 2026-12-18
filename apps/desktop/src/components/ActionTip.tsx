// A button's name on hover, with its keyboard shortcut when it has one
import type { ReactNode } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { keysOf, type Action } from "@/lib/keymap";
import { useBindings } from "@/state/keys";
import { Keys } from "./Keys";

export function ActionTip({ label, action, children }: { label: string; action?: Action; children: ReactNode }) {
  const bindings = useBindings();
  const keys = action ? keysOf(bindings[action]) : [];
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom" className="flex items-center gap-2">
        {label}
        {keys.length > 0 && <Keys keys={keys} onPrimary />}
      </TooltipContent>
    </Tooltip>
  );
}
