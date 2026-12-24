// Model and effort in one chip and one menu: the models, then "Effort ›" opening the effort levels to the side.
// Agents with only one of the two get just that list.
import { Check, ChevronRight, ChevronsUpDown, CornerDownLeft, Search } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useState } from "react";

import { PLAIN_TEXT } from "@/lib/fields";
import { useT } from "@/i18n";
import type { ConfigOption } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ProviderLogo } from "../icons";
import { CHIP_TRIGGER } from "./chip";

// Capped at the room Radix measures around the trigger. A long list scrolls inside SCROLL while the Effort row stays pinned below it.
const MAX_HEIGHT = "max-h-[min(var(--radix-dropdown-menu-content-available-height),28rem)]";
const SCROLL = "min-h-0 flex-1 overflow-y-auto overscroll-contain";
const CONTENT = "z-[58] min-w-[11rem] flex flex-col overflow-hidden nested-surface-1 border bg-popover text-popover-foreground shadow-md";
/** The search box appears once the list is long enough to need it */
/** What a model id looks like: no spaces, as API model ids and aliases are (claude-opus-5-6, gpt-6.1, opus[1m]) */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,127}$/;
const ITEM =
  "relative flex h-8 w-full shrink-0 cursor-default items-center gap-2 rounded-md pr-8 pl-2 text-sm outline-hidden select-none data-[highlighted]:bg-accent data-[state=open]:bg-accent";

/** An effort level as the label shows it: the first letter in capitals (Medium, High, Xhigh) */
const focusOnMount = (el: HTMLInputElement | null) => {
  if (el) requestAnimationFrame(() => el.focus());
};
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function Choices({
  option,
  onPick,
  query = "",
  hideEmpty = false,
}: {
  option: ConfigOption;
  onPick: (v: string) => void;
  query?: string;
  hideEmpty?: boolean;
}) {
  const t = useT();
  const needle = query.trim().toLowerCase();
  const choices = needle ? option.choices.filter((c) => `${c.name} ${c.value}`.toLowerCase().includes(needle)) : option.choices;
  if (choices.length === 0) return hideEmpty ? null : <p className="px-2 py-2 text-sm text-muted-foreground">{t("composer.modelEmpty")}</p>;
  return (
    <DropdownMenu.RadioGroup value={option.current ?? ""} onValueChange={onPick}>
      {choices.map((c) => (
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
  align = "start",
}: {
  agent: string;
  model: ConfigOption | null | undefined;
  effort: ConfigOption | null | undefined;
  onSet: (category: "model" | "thought_level", value: string) => void;
  /** The edge of the chip the menu lines up with; "end" inside the input, where the chip is also as tall as the buttons */
  align?: "start" | "end";
}) {
  const t = useT();
  const inside = align === "end";
  const [query, setQuery] = useState("");

  if (!model && !effort) return null;
  // The search line is also where a model id the agent does not list is typed in (one newer than its list, say)
  const searchable = !!model;
  const typed = query.trim();
  const customId = model && MODEL_ID.test(typed) && !model.choices.some((c) => c.value === typed) ? typed : null;
  const modelName = model ? (model.choices.find((c) => c.value === model.current)?.name ?? model.current) : null;
  const effortName = effort?.current ? capitalize(effort.current) : effort?.current;
  const label = [model && t("composer.modelLabel"), effort && t("composer.effortLabel")].filter(Boolean).join(" / ");

  return (
    <DropdownMenu.Root onOpenChange={() => setQuery("")}>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label={label} className={cn(CHIP_TRIGGER, "relative flex min-w-0 items-center gap-1.5 whitespace-nowrap", inside && "h-7")}>
          {model && (
            // The model name matters more than the effort, so it keeps its room and the effort gives way first
            <span className={cn("flex shrink items-center gap-1", inside ? "min-w-3 @[14rem]:min-w-12" : "min-w-12")}>
              <ProviderLogo agent={agent} className="size-3 shrink-0 text-muted-foreground" />
              <span className={cn("truncate font-semibold", inside && "hidden @[11rem]:inline")}>{modelName}</span>
            </span>
          )}
          {effort && (
            <span className={cn("min-w-0 shrink-[100] truncate text-muted-foreground", inside && model && "hidden @[18rem]:inline")}>{effortName}</span>
          )}
          {/* Wrapped: the chip style hides a trailing svg (meant for Select's own chevron) */}
          <span className={cn("flex shrink-0", inside && "hidden @[18rem]:flex")}>
            <ChevronsUpDown className="size-3 text-muted-foreground" aria-hidden />
          </span>
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content side="top" align={align} sideOffset={6} className={cn(CONTENT, MAX_HEIGHT)}>
          {searchable && (
            // The first item keeps the same gap below the search line as the last one keeps above the menu's edge
            <div className="mb-(--nested-padding) flex shrink-0 items-center gap-2 border-b px-2">
              <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <input
                // Radix moves focus to the menu itself once it opens, so take it back a frame later
                ref={focusOnMount}
                {...PLAIN_TEXT}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("composer.modelSearch")}
                aria-label={t("composer.modelSearch")}
                className="h-8 w-full bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
                // Menu typeahead would swallow typed characters; only Esc and the arrows are left to the menu.
                onKeyDown={(e) => {
                  if (e.key === "Escape" || e.key === "ArrowDown" || e.key === "ArrowUp") return;
                  e.stopPropagation();
                  if (e.key === "Enter" && model) {
                    const first = model.choices.find((c) => `${c.name} ${c.value}`.toLowerCase().includes(query.trim().toLowerCase()));
                    const pick = first?.value ?? customId;
                    if (pick) {
                      onSet("model", pick);
                      e.currentTarget.blur();
                    }
                  }
                }}
              />
            </div>
          )}
          <div className={SCROLL}>
            {model ? (
              <>
                <Choices option={model} query={query} onPick={(v) => onSet("model", v)} hideEmpty={!!customId} />
                {customId && (
                  <DropdownMenu.Item className={ITEM} onSelect={() => onSet("model", customId)}>
                    <CornerDownLeft className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="truncate">{t("composer.modelUseId", { id: customId })}</span>
                  </DropdownMenu.Item>
                )}
              </>
            ) : (
              effort && <Choices option={effort} onPick={(v) => onSet("thought_level", v)} />
            )}
          </div>
          {model && effort && (
            <>
              <DropdownMenu.Separator className="-mx-1 my-1 h-px shrink-0 bg-border" />
              <DropdownMenu.Sub>
                <DropdownMenu.SubTrigger className={cn(ITEM, "pr-2")}>
                  {t("composer.effortLabel")}
                  <span className="ml-auto text-xs text-muted-foreground">{effortName}</span>
                  <span className="flex rounded-sm">
                    <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
                  </span>
                </DropdownMenu.SubTrigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.SubContent sideOffset={6} alignOffset={-4} className={cn(CONTENT, MAX_HEIGHT, "min-w-[9rem]")}>
                    <div className={SCROLL}>
                      <Choices option={effort} onPick={(v) => onSet("thought_level", v)} />
                    </div>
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
