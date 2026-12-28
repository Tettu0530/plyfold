import { Check } from "lucide-react";

import { cn } from "@/lib/utils";
import { Spinner } from "./agentLogo";

/** `action`: the person does it. `later`: waits for the steps before it */
export type StepState = "done" | "working" | "action" | "later";

/** A numbered step, with what to do for it below its title */
export function SetupStep({
  n,
  state = "action",
  title,
  detail,
  children,
}: {
  n: number;
  state?: StepState;
  title: string;
  detail?: string;
  children?: React.ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-md border font-mono text-xs tabular-nums",
          state !== "action" && "text-muted-foreground",
        )}
      >
        {state === "done" ? <Check className="size-3.5" aria-hidden /> : state === "working" ? <Spinner className="size-3.5" aria-hidden /> : n}
      </span>
      <div className="flex min-w-0 grow flex-col gap-3" role={state === "working" ? "status" : undefined}>
        <div className="flex flex-col gap-1">
          <span className={cn("font-medium", (state === "done" || state === "later") && "text-muted-foreground")}>{title}</span>
          {detail && <p className="text-xs leading-relaxed text-muted-foreground">{detail}</p>}
        </div>
        {children}
      </div>
    </li>
  );
}
