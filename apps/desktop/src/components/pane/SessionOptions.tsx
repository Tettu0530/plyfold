// The model, effort and mode pickers of a session or a draft

import { useMemo } from "react";

import type { ApprovalMode, Category, ConfigOption, SessionDetails } from "@/lib/types";
import { useT } from "@/i18n";
import { Hand, Repeat, RotateCw } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { ModelMenu } from "./ModelMenu";
import { useStore } from "@/state/store";
import { isDangerMode, ModeIcon, modeLabel, Spinner } from "../icons";
import { CHIP_TRIGGER } from "./chip";
import { Keys } from "../Keys";

export function option(info: SessionDetails | null, c: Category): ConfigOption | undefined {
  return info?.config.find((o) => o.category === c);
}

export function currentMode(info: SessionDetails | null): string | null {
  return option(info, "mode")?.current ?? info?.current_mode ?? null;
}

export function modeChoices(info: SessionDetails | null): string[] {
  const o = option(info, "mode");
  if (o) return o.choices.map((c) => c.value);
  return info?.modes.map((m) => m.value) ?? [];
}

type SetOption = (c: Category, v: string) => void | Promise<void>;

/** The model and effort of a session, one chip and one menu. With `profile`, its list can be read again from the agent */
export function ModelSelect({
  agent,
  profile,
  info,
  onSet,
  align,
}: {
  agent: string;
  profile?: string | null;
  info: SessionDetails | null;
  onSet: SetOption;
  align?: "start" | "end";
}) {
  const read = useStore((s) => (profile ? s.optionReads[profile] : undefined));
  const latest = useStore((s) => (profile ? s.infoCache[profile]?.config.find((o) => o.category === "model")?.choices : undefined));
  const own = option(info, "model");
  // A running agent keeps the list it started with; what the profile was found to offer since is added to it
  const model = useMemo(() => {
    const added = latest?.filter((c) => !own?.choices.some((o) => o.value === c.value)) ?? [];
    return own && added.length ? { ...own, choices: [...own.choices, ...added] } : own;
  }, [own, latest]);
  const refresh = profile
    ? { reading: !!read?.reading, error: read?.error ?? null, run: () => useStore.getState().refreshProfileOptions(profile, true) }
    : undefined;
  return <ModelMenu agent={agent} model={model} effort={option(info, "thought_level")} onSet={onSet} align={align} refresh={refresh} />;
}

/** In place of the model chip while a profile's models are not known: they are being read, or can be read again */
export function ChoicesNote({ profile }: { profile: string }) {
  const t = useT();
  const read = useStore((s) => s.optionReads[profile]);
  if (read?.reading) {
    return (
      <span role="status" className="flex min-w-0 items-center gap-1.5 px-1.5 text-xs text-muted-foreground">
        <Spinner className="size-3 shrink-0" />
        <span className="truncate">{t("draft.choicesReading")}</span>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-0.5 text-xs text-muted-foreground">
      <span className="min-w-0 truncate pl-1.5" title={read?.error ?? undefined}>
        {t(read?.error ? "draft.choicesFailed" : "draft.choicesAfterStart")}
      </span>
      <button
        type="button"
        aria-label={t("composer.modelRefresh")}
        title={t("composer.modelRefresh")}
        onClick={() => useStore.getState().refreshProfileOptions(profile, true)}
        className="flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-foreground"
      >
        <RotateCw className="size-3.5" aria-hidden />
      </button>
    </span>
  );
}

/**
 * What the agent may do without asking: its own modes in a coding session, or Ask / Auto (approvalMode) in an everyday
 * conversation or side chat. ⇧⇥ in the input goes through them
 */
export function ModeSelect({
  info,
  onSet,
  approvalMode,
  approvalHint,
  onApprovalMode,
  compact = false,
}: {
  info: SessionDetails | null;
  onSet: SetOption;
  approvalMode?: ApprovalMode;
  approvalHint?: string;
  onApprovalMode?: (mode: ApprovalMode) => void;
  /** Inside the input: only the icon when there is little room */
  compact?: boolean;
}) {
  const t = useT();
  const approvalOnly = !!(approvalMode && onApprovalMode);
  const mode = approvalOnly ? approvalMode : currentMode(info);
  const modes: readonly string[] = approvalOnly ? ["ask", "auto"] : info?.mode_locked ? [] : modeChoices(info);
  if (modes.length === 0) return null;
  const danger = (m: string | null) => !approvalOnly && isDangerMode(m);
  const icon = (m: string | null) =>
    approvalOnly ? (
      m === "auto" ? (
        <Repeat className="size-3.5 shrink-0" aria-hidden />
      ) : (
        <Hand className="size-3.5 shrink-0" aria-hidden />
      )
    ) : (
      <ModeIcon mode={m} />
    );
  const label = (m: string | null) => (approvalOnly ? (m === "auto" ? t("composer.approvalAuto") : t("composer.approvalAsk")) : modeLabel(m));
  const description = approvalOnly
    ? approvalHint
    : option(info, "mode")
        ?.choices.find((choice) => choice.value === mode)
        ?.description?.trim() || info?.modes.find((choice) => choice.value === mode)?.description?.trim();
  return (
    <Select value={mode ?? undefined} onValueChange={(v) => (approvalOnly ? onApprovalMode(v as ApprovalMode) : onSet("mode", v))}>
      <Tooltip>
        <TooltipTrigger asChild>
          <SelectTrigger
            aria-label={t("composer.switchMode", { mode: label(mode) })}
            className={cn(
              CHIP_TRIGGER,
              "min-w-0",
              danger(mode) ? "text-error" : "text-muted-foreground hover:text-foreground",
              compact && "hidden h-7 data-[size=default]:h-7 @[11rem]:flex",
            )}
          >
            {icon(mode)}
            <span className={cn("min-w-0 truncate", compact && "hidden @[21rem]:inline")}>{label(mode)}</span>
          </SelectTrigger>
        </TooltipTrigger>
        {/* The ⇧⇥ hint lives here rather than inside the chip */}
        <TooltipContent side="top" className="flex max-w-[min(20rem,var(--radix-tooltip-content-available-width))] flex-col gap-1.5">
          {compact && <span className="font-medium">{label(mode)}</span>}
          <span>{description || t("composer.modeHint")}</span>
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <Keys keys={["shift", "tab"]} />
            {t("composer.cycleMode")}
          </span>
        </TooltipContent>
      </Tooltip>
      <SelectContent position="popper" side="top" align="start" sideOffset={6} className="z-[58]">
        {modes.map((m) => (
          <SelectItem key={m} value={m} className={cn(danger(m) && "text-error")}>
            <span className="flex items-center gap-1.5">
              {icon(m)}
              {label(m)}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Whether a session's model, effort or mode can be chosen yet */
export const hasChoices = (info: SessionDetails | null) => !!option(info, "model") || !!option(info, "thought_level") || modeChoices(info).length > 0;
