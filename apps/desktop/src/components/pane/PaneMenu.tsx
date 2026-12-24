import { Equal, PanelBottom, PanelLeft, PanelRight, PanelTop, X } from "lucide-react";
import { ContextMenu } from "radix-ui";

import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import type { Edge } from "@/state/layout";
import { useStore } from "@/state/store";
import { MENU_ITEM, pickByKey, Shortcut } from "../SessionMenu";

const SPLITS = [
  { edge: "top", key: "pane.splitUp", Icon: PanelTop, k: "u" },
  { edge: "bottom", key: "pane.splitDown", Icon: PanelBottom, k: "d" },
  { edge: "left", key: "pane.splitLeft", Icon: PanelLeft, k: "l" },
  { edge: "right", key: "pane.splitRight", Icon: PanelRight, k: "r" },
] as const;

/** Split up, down, left and right, for a context menu */
export function SplitItems({ onSplit }: { onSplit: (edge: Edge) => void }) {
  const t = useT();
  return SPLITS.map(({ edge, key, Icon, k }) => (
    <ContextMenu.Item key={edge} data-key={k} className={MENU_ITEM} onSelect={() => onSplit(edge)}>
      <Icon className="size-3.5 text-muted-foreground" aria-hidden />
      {t(key)}
      <Shortcut k={k} />
    </ContextMenu.Item>
  ));
}

export const MenuDivider = () => <ContextMenu.Separator className="mx-1 my-0.5 h-px bg-border" />;

/** Context menu for a pane: close it (W), split it (U / D / L / R), even out the layout (E) */
export function PaneMenu({ slot, children }: { slot: number; children: React.ReactNode }) {
  const t = useT();

  const removable = useStore((s) => s.paneCount > 1);
  const split = (edge: Edge) => {
    const s = useStore.getState();
    s.focusPane(s.splitPane(slot, edge, null));
  };
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          onKeyDown={pickByKey}
          className={cn(
            "z-[80] flex min-w-52 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground shadow-[0_8px_24px_var(--shadow-color)]",
          )}
        >
          <ContextMenu.Item data-key="w" className={MENU_ITEM} disabled={!removable} onSelect={() => useStore.getState().removePane(slot)}>
            <X className="size-3.5 text-muted-foreground" aria-hidden />
            {t("pane.removePane")}
            <Shortcut k="w" />
          </ContextMenu.Item>
          <MenuDivider />
          <SplitItems onSplit={split} />
          <MenuDivider />
          <ContextMenu.Item data-key="e" className={MENU_ITEM} disabled={!removable} onSelect={() => useStore.getState().evenLayout()}>
            <Equal className="size-3.5 text-muted-foreground" aria-hidden />
            {t("pane.evenLayout")}
            <Shortcut k="e" />
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
