// The model, effort and mode of the open session: a chip each, which opens a sheet with what the agent offers
import { useState } from "react";

import { isDangerMode, ModeIcon, modeLabel } from "@/components/modes";
import { useT, type MessageKey } from "@/i18n";
import type { Category, ConfigOption } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { Info } from "./feed";
import { send, type Failure } from "./send";
import { Sheet, SheetRow } from "./ui";

const TITLES: Partial<Record<Category, MessageKey>> = { mode: "remote.mode", model: "remote.model", thought_level: "remote.effort" };
const ORDER: Category[] = ["mode", "model", "thought_level"];

export function Options({ info, onFailure }: { info: Info; onFailure: (failure: Failure | null) => void }) {
  return ORDER.flatMap((category) => {
    const option = info.options.find((o) => o.category === category);
    return option && option.choices.length > 0 ? [<Option key={category} option={option} info={info} onFailure={onFailure} />] : [];
  });
}

function Option({ option, info, onFailure }: { option: ConfigOption; info: Info; onFailure: (failure: Failure | null) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const isMode = option.category === "mode";
  const title = t(TITLES[option.category]!);
  const nameOf = (value: string | null, name?: string) => (isMode ? modeLabel(value) : (name ?? value ?? ""));
  const current = nameOf(option.current, option.choices.find((c) => c.value === option.current)?.name);
  const choose = async (value: string) => {
    setOpen(false);
    if (value === option.current) return;
    setBusy(true);
    onFailure(await send.option(info.session, option.id, value));
    setBusy(false);
  };
  return (
    <>
      <button
        type="button"
        aria-label={`${title}: ${current}`}
        disabled={busy || (isMode && info.locked)}
        onClick={() => setOpen(true)}
        className={cn(
          "flex h-10 max-w-44 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground active:bg-accent disabled:opacity-50",
          isMode && isDangerMode(option.current) && "text-error",
        )}
      >
        {isMode && <ModeIcon mode={option.current} className="size-4" />}
        <span className="truncate">{current}</span>
      </button>
      <Sheet title={title} open={open} onClose={() => setOpen(false)}>
        {option.choices.map((c) => (
          <SheetRow
            key={c.value}
            icon={isMode && <ModeIcon mode={c.value} className={cn("size-4 text-muted-foreground", isDangerMode(c.value) && "text-error")} />}
            label={nameOf(c.value, c.name)}
            detail={c.description}
            on={c.value === option.current}
            onClick={() => void choose(c.value)}
          />
        ))}
      </Sheet>
    </>
  );
}
