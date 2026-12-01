// Model and effort in one chip and one menu: the models, then "Effort ›" opening the effort levels to the side.
// Agents with only one of the two get just that list.
import { Check, ChevronRight, ChevronsUpDown } from "lucide-react";
import { DropdownMenu } from "radix-ui";

import { useT } from "@/i18n";
import type { ConfigOption } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ProviderLogo } from "../icons";
import { CHIP_TRIGGER } from "./chip";

const CONTENT = "z-[58] min-w-[11rem] overflow-y-auto nested-surface-1 border bg-popover text-popover-foreground shadow-md";
const ITEM =
  "relative flex h-8 w-full cursor-default items-center gap-2 rounded-md pr-8 pl-2 text-sm outline-hidden select-none data-[highlighted]:bg-accent data-[state=open]:bg-accent";

/** An effort level as the label shows it: the first letter in capitals (Medium, High, Xhigh) */
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function Choices({ option, onPick }: { option: ConfigOption; onPick: (v: string) => void }) {
  return (
    <DropdownMenu.RadioGroup value={option.current ?? ""} onValueChange={onPick}>
      {option.choices.map((c) => (
        <DropdownMenu.RadioItem key={c.value} value={c.value} className={ITEM}>
          {option.category === "thought_level" ? capitalize(c.name) : c.name}
          <DropdownMenu.ItemIndicator className="absolute right-2 flex size-3.5 items-center justify-center">
            <Check className="size-4" aria-hidden />
          </DropdownMenu.ItemIndicator>
        </DropdownMenu.RadioItem>
      ))}
    </DropdownMenu.RadioGroup>
  );
}

export function ModelMenu({
  agent,
  model,
  effort,
  onSet,
}: {
  agent: string;
  model: ConfigOption | null | undefined;
  effort: ConfigOption | null | undefined;
  onSet: (category: "model" | "thought_level", value: string) => void;
}) {
  const t = useT();

  if (!model && !effort) return null;
  const modelName = model ? (model.choices.find((c) => c.value === model.current)?.name ?? model.current) : null;
  const effortName = effort?.current ? capitalize(effort.current) : effort?.current;
  const label = [model && t("composer.modelLabel"), effort && t("composer.effortLabel")].filter(Boolean).join(" / ");

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label={label} className={cn(CHIP_TRIGGER, "relative flex items-center gap-1.5 whitespace-nowrap")}>
          {model && (
            <span className="flex items-center gap-1">
              <ProviderLogo agent={agent} className="size-3 text-muted-foreground" />
              <span className="font-semibold">{modelName}</span>
            </span>
          )}
          {effort && <span className="text-muted-foreground">{effortName}</span>}
          {/* Wrapped: the chip style hides a trailing svg (meant for Select's own chevron) */}
          <span className="flex">
            <ChevronsUpDown className="size-3 text-muted-foreground" aria-hidden />
          </span>
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content side="top" align="start" sideOffset={6} className={cn(CONTENT)}>
          {model ? (
            <Choices option={model} onPick={(v) => onSet("model", v)} />
          ) : (
            effort && <Choices option={effort} onPick={(v) => onSet("thought_level", v)} />
          )}
          {model && effort && (
            <>
              <DropdownMenu.Separator className="-mx-1 my-1 h-px bg-border" />
              <DropdownMenu.Sub>
                <DropdownMenu.SubTrigger className={cn(ITEM, "pr-2")}>
                  {t("composer.effortLabel")}
                  <span className="ml-auto text-xs text-muted-foreground">{effortName}</span>
                  <span className="flex rounded-sm">
                    <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
                  </span>
                </DropdownMenu.SubTrigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.SubContent sideOffset={6} alignOffset={-4} className={cn(CONTENT, "min-w-[9rem]")}>
                    <Choices option={effort} onPick={(v) => onSet("thought_level", v)} />
                  </DropdownMenu.SubContent>
                </DropdownMenu.Portal>
              </DropdownMenu.Sub>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
