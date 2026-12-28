// The strip of icons at the window's left edge: it switches between Home (the sidebar and the panes) and the other
// screens, and is always there
import { FolderGit2, History, House, KeyRound, MonitorSmartphone, Puzzle, Search, Settings, Trash2 } from "lucide-react";
import { useMemo, useState, type ComponentProps, type ReactNode } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useT } from "@/i18n";
import { keysOf } from "@/lib/keymap";
import { cn } from "@/lib/utils";
import { useBindings } from "@/state/keys";
import { COMPARISON_HISTORY_PANE, isTrashedRecord, useStore } from "@/state/store";
import { atHome } from "@/state/store/settings";
import { useLinks } from "@/state/store/links";
import { Keys } from "./Keys";
import { TrashList } from "./TrashList";

function RailButton({ label, on, className, ...props }: { label: string; on: boolean } & ComponentProps<"button">) {
  return (
    <button
      type="button"
      aria-label={label}
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground",
        on && "bg-accent text-foreground",
        className,
      )}
      {...props}
    />
  );
}

/** Icons have no text beside them, so the name (and key) shows at once on hover or focus */
function Tip({ label, keys, children }: { label: string; keys?: string[]; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right" sideOffset={4} className="flex items-center gap-2">
        {label}
        {keys && <Keys keys={keys} onPrimary />}
      </TooltipContent>
    </Tooltip>
  );
}

/** A screen to switch to. The one on view is marked, and clicking it again changes nothing */
function Place({
  label,
  name = label,
  keys,
  on,
  open,
  children,
}: {
  label: string;
  name?: string;
  keys?: string[];
  on: boolean;
  open: () => void;
  children: ReactNode;
}) {
  return (
    <Tip label={label} keys={keys}>
      <RailButton label={name} on={on} aria-current={on ? "page" : undefined} onClick={() => !on && open()} className="relative">
        {children}
      </RailButton>
    </Tip>
  );
}

export function Rail() {
  const t = useT();
  const bindings = useBindings();
  const searchOpen = useStore((s) => s.searchOpen);
  const home = useStore(atHome);
  const profilesOpen = useStore((s) => !!s.profilesView);
  const settingsOpen = useStore((s) => !!s.settingsView);
  const pluginsOpen = useStore((s) => s.pluginsView);
  const reposOpen = useStore((s) => !!s.reposView);
  const remoteOpen = useStore((s) => s.remoteView);
  const asking = useLinks((l) => l.waiting.length > 0);
  const { setSearchOpen, openInPane, openProfiles, openSettings, openPlugins, openRepos, openRemote, goHome } = useStore.getState();
  return (
    <nav aria-label={t("sidebar.rail")} className="flex w-11 shrink-0 flex-col items-center gap-1 border-r bg-sidebar py-1.5">
      <Place label={t("sidebar.home")} keys={home ? undefined : ["esc"]} on={home} open={goHome}>
        <House className="size-4" aria-hidden />
      </Place>
      <Tip label={t("sidebar.search")} keys={keysOf(bindings.search)}>
        <RailButton label={t("sidebar.search")} on={searchOpen} aria-haspopup="dialog" aria-expanded={searchOpen} onClick={() => setSearchOpen(true)}>
          <Search className="size-4" aria-hidden />
        </RailButton>
      </Tip>
      <Tip label={t("compare.history")}>
        {/* It opens as a tab at Home, so Home is what is marked */}
        <RailButton label={t("compare.history")} on={false} onClick={() => void openInPane(COMPARISON_HISTORY_PANE, undefined, COMPARISON_HISTORY_PANE)}>
          <History className="size-4" aria-hidden />
        </RailButton>
      </Tip>
      <Place label={t("settings.sectionRepos")} on={reposOpen} open={openRepos}>
        <FolderGit2 className="size-4" aria-hidden />
      </Place>
      <Place label={t("remote.title")} name={asking ? `${t("remote.title")}, ${t("remote.awaitingApproval")}` : undefined} on={remoteOpen} open={openRemote}>
        <MonitorSmartphone className="size-4" aria-hidden />
        {asking && <span className="absolute top-1 right-1 size-1.5 rounded-full bg-permission" aria-hidden />}
      </Place>
      <Place label={t("settings.sectionPlugins")} on={pluginsOpen} open={openPlugins}>
        <Puzzle className="size-4" aria-hidden />
      </Place>
      <span className="grow" />
      <TrashButton />
      <Place label={t("sidebar.profiles")} on={profilesOpen} open={openProfiles}>
        <KeyRound className="size-4" aria-hidden />
      </Place>
      <Place label={t("sidebar.settings")} keys={keysOf(bindings.settings)} on={settingsOpen} open={openSettings}>
        <Settings className="size-4" aria-hidden />
      </Place>
    </nav>
  );
}

function TrashButton() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const records = useStore((s) => s.records);
  const items = useMemo(
    () =>
      Object.values(records)
        .filter(isTrashedRecord)
        .sort((a, b) => (b.trashed_at ?? 0) - (a.trashed_at ?? 0)),
    [records],
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <RailButton label={t("sidebar.trash")} on={open}>
              <Trash2 className="size-4" aria-hidden />
            </RailButton>
          </PopoverTrigger>
        </TooltipTrigger>
        {!open && (
          <TooltipContent side="right" sideOffset={4}>
            {t("sidebar.trash")}
          </TooltipContent>
        )}
      </Tooltip>
      <PopoverContent side="right" align="end" sideOffset={10} inset="compact" className="z-[58] flex w-80 flex-col gap-1">
        <div className="flex items-baseline gap-2 px-2 py-0.5">
          <span className="grow font-medium">{t("sidebar.trash")}</span>
          {items.length > 0 && <span className="font-mono text-xs text-muted-foreground tabular">{items.length}</span>}
        </div>
        <TrashList items={items} onKept={useStore.getState().noteKeptBranches} />
      </PopoverContent>
    </Popover>
  );
}
