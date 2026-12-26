// The mode, and the model with its effort: the message box's two chips, each opening a sheet with what the agent offers
import { useState } from "react";

import { AgentLogo } from "@/components/agentLogo";
import { isDangerMode, ModeIcon, modeLabel } from "@/components/modes";
import { ModelLabel } from "@/components/pane/composerParts";
import { useT } from "@/i18n";
import type { Category, ConfigOption } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useSend } from "./computers";
import type { Info } from "./feed";
import type { Failure } from "./send";
import { Heading, Sheet, SheetRow } from "./ui";

export const CHIP = "flex h-9 min-w-0 items-center gap-1 rounded-md px-1.5 text-xs hover:bg-accent active:bg-accent disabled:opacity-50";

interface Props {
  info: Info;
  onFailure: (failure: Failure | null) => void;
}

const optionOf = (info: Info, category: Category) => {
  const option = info.options.find((o) => o.category === category);
  return option && option.choices.length > 0 ? option : null;
};
const currentName = (option: ConfigOption | null) => option && (option.choices.find((c) => c.value === option.current)?.name ?? option.current);

function useChoose({ info, onFailure }: Props) {
  const send = useSend();
  const [busy, setBusy] = useState(false);
  const choose = async (option: ConfigOption, value: string) => {
    if (value === option.current) return;
    setBusy(true);
    onFailure(await send.option(info.session, option.id, value));
    setBusy(false);
  };
  return { busy, choose };
}

export function ModeChip(props: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { busy, choose } = useChoose(props);
  const option = optionOf(props.info, "mode");
  if (!option) return null;
  const label = modeLabel(option.current);
  const danger = (mode: string | null) => isDangerMode(mode) && "text-error";
  return (
    <>
      <button
        type="button"
        aria-label={`${t("remote.mode")}: ${label}`}
        disabled={busy || props.info.locked}
        onClick={() => setOpen(true)}
        className={cn(CHIP, "size-9 shrink-0 justify-center px-0", danger(option.current) || "text-muted-foreground")}
      >
        <ModeIcon mode={option.current} className="size-4" />
      </button>
      <Sheet title={t("remote.mode")} open={open} onClose={() => setOpen(false)}>
        {option.choices.map((c) => (
          <SheetRow
            key={c.value}
            icon={<ModeIcon mode={c.value} className={cn("size-3.5", danger(c.value) || "text-muted-foreground")} />}
            label={modeLabel(c.value)}
            detail={c.description}
            on={c.value === option.current}
            onClick={() => {
              setOpen(false);
              void choose(option, c.value);
            }}
          />
        ))}
      </Sheet>
    </>
  );
}

export function ModelChip({ agent, ...props }: Props & { agent: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { busy, choose } = useChoose(props);
  const model = optionOf(props.info, "model");
  const effort = optionOf(props.info, "thought_level");
  if (!model && !effort) return null;
  const names = [currentName(model), currentName(effort)].filter(Boolean).join(" ");
  return (
    <>
      <button type="button" aria-label={`${t("remote.model")}: ${names}`} disabled={busy} onClick={() => setOpen(true)} className={cn(CHIP, "shrink")}>
        <ModelLabel logo={<AgentLogo agent={agent} className="size-3" />} model={currentName(model)} effort={currentName(effort)} inside />
      </button>
      <Sheet title={t("remote.model")} open={open} onClose={() => setOpen(false)}>
        {model?.choices.map((c) => (
          <SheetRow key={c.value} label={c.name} detail={c.description} on={c.value === model.current} onClick={() => void choose(model, c.value)} />
        ))}
        {effort && (
          <div className="mt-1 border-t pt-1">
            <Heading>{t("remote.effort")}</Heading>
            {effort.choices.map((c) => (
              <SheetRow key={c.value} label={c.name} detail={c.description} on={c.value === effort.current} onClick={() => void choose(effort, c.value)} />
            ))}
          </div>
        )}
      </Sheet>
    </>
  );
}
