// The head of the sidebar when other computers are linked: whose sessions are listed, and a menu to change it
import { ChevronsUpDown, Check, Monitor, MonitorSmartphone, Pencil, Shield } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useState } from "react";

import { useT } from "@/i18n";
import type { LinkedComputer } from "@/lib/types";
import { cn } from "@/lib/utils";
import { showComputer } from "@/state/shownComputer";
import { useStore } from "@/state/store";
import { renameDevice, useLinkStanding } from "@/state/store/links";
import { RenameField } from "./RenameField";
import { MENU_ITEM } from "./SessionMenu";

/** What a computer's sessions have to tell: one waits for an answer, or one ended unseen */
export type ComputerNews = "waiting" | "unread" | null;

const HERE = "here";

export function ComputerSwitcher({ computers, shown, news }: { computers: LinkedComputer[]; shown: string | null; news: (pc: string | null) => ComputerNews }) {
  const t = useT();
  const current = computers.find((c) => c.id === shown);
  const link = useLinkStanding(current?.id);
  const [renaming, setRenaming] = useState(false);
  const name = current?.name ?? t("sidebar.thisComputer");
  if (renaming && current)
    return (
      <div className="min-w-0 grow">
        <RenameField name={name} label={t("remote.deviceName")} onSave={(to) => renameDevice(current.device, to)} onClose={() => setRenaming(false)} />
      </div>
    );
  const elsewhere = [null, ...computers.map((c) => c.id)].filter((pc) => pc !== (current?.id ?? null)).map(news);
  const why = current && link.at !== "connected" ? link.text : null;
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label={t("sidebar.switchComputer", { name })}
          title={why ? `${name}\n${why}` : name}
          className="flex h-7 min-w-0 grow items-center gap-1.5 rounded-lg px-2 text-foreground hover:bg-accent data-[state=open]:bg-accent"
        >
          <Monitor className={cn("size-3.5 shrink-0", why && "text-muted-foreground")} aria-hidden />
          <span className={cn("min-w-0 truncate font-medium", why && "text-muted-foreground")}>{current ? name : t("sidebar.thisComputerShort")}</span>
          <NewsMark news={elsewhere.includes("waiting") ? "waiting" : elsewhere.includes("unread") ? "unread" : null} elsewhere />
          <ChevronsUpDown className="ml-auto size-3 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={4}
          // The name's field takes the focus, not the button it replaces
          onCloseAutoFocus={(e) => renaming && e.preventDefault()}
          className="z-[80] flex max-w-80 min-w-56 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground shadow-md"
        >
          <DropdownMenu.RadioGroup value={current?.id ?? HERE} onValueChange={(v) => showComputer(v === HERE ? null : v)} className="flex flex-col gap-0.5">
            <ComputerItem name={t("sidebar.thisComputer")} news={news(null)} />
            {computers.map((c) => (
              <ComputerItem key={c.id} pc={c.id} name={c.name} news={news(c.id)} />
            ))}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className="my-0.5 h-px bg-border" />
          {current && (
            <DropdownMenu.Item className={MENU_ITEM} onSelect={() => setRenaming(true)}>
              <Pencil className="size-3.5 text-muted-foreground" aria-hidden />
              {t("sessionMenu.rename")}
            </DropdownMenu.Item>
          )}
          <DropdownMenu.Item className={MENU_ITEM} onSelect={() => useStore.getState().openRemote()}>
            <MonitorSmartphone className="size-3.5 text-muted-foreground" aria-hidden />
            {t("remote.title")}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function ComputerItem({ pc, name, news }: { pc?: string; name: string; news: ComputerNews }) {
  const link = useLinkStanding(pc);
  return (
    <DropdownMenu.RadioItem value={pc ?? HERE} className={MENU_ITEM}>
      <Monitor className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 truncate">{name}</span>
      <NewsMark news={news} />
      {pc && link.at !== "connected" && <span className="min-w-0 shrink-[2] truncate text-xs text-muted-foreground">{link.text}</span>}
      <DropdownMenu.ItemIndicator className="ml-auto pl-2">
        <Check className="size-3.5" aria-hidden />
      </DropdownMenu.ItemIndicator>
    </DropdownMenu.RadioItem>
  );
}

function NewsMark({ news, elsewhere }: { news: ComputerNews; elsewhere?: boolean }) {
  const t = useT();
  if (!news) return null;
  const label = t(
    news === "waiting" ? (elsewhere ? "sidebar.waitingElsewhere" : "status.awaitingPermission") : elsewhere ? "sidebar.unreadElsewhere" : "sidebar.unread",
  );
  return (
    <span role="img" aria-label={label} title={label} className="flex shrink-0 items-center">
      {news === "waiting" ? <Shield className="size-3.5 text-permission" aria-hidden /> : <span className="size-1.5 rounded-full bg-foreground" />}
    </span>
  );
}
