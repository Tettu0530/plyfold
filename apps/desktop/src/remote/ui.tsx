// The parts every screen of the phone's page is made of. They look as the window's do; what is touched is larger
import { Check, ChevronLeft, X, type LucideIcon } from "lucide-react";
import { Dialog } from "radix-ui";
import { useRef } from "react";

import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { goBack, useWide, type Route } from "./nav";

export function IconButton({
  Icon,
  label,
  className,
  iconClassName,
  ...rest
}: { Icon: LucideIcon; label: string; iconClassName?: string } & React.ComponentProps<"button">) {
  return (
    <button
      type="button"
      aria-label={label}
      className={cn(
        "grid size-10 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent disabled:opacity-40",
        className,
      )}
      {...rest}
    >
      <Icon className={cn("size-4", iconClassName)} aria-hidden />
    </button>
  );
}

/** A screen's top, like the window's row of tabs. `parent`: where its back button leads; none on the first screens */
export function TopBar({ title, icon, parent, children }: { title: string; icon?: React.ReactNode; parent?: Route; children?: React.ReactNode }) {
  const t = useT();
  // The list is beside it
  const back = useWide() && parent?.page === "home" ? undefined : parent;
  return (
    <header className={cn("flex h-11 shrink-0 items-center gap-1 pr-1", parent ? "border-b bg-card" : "text-muted-foreground", back ? "pl-1" : "pl-4")}>
      {back && <IconButton Icon={ChevronLeft} label={t("remote.back")} onClick={() => goBack(back)} />}
      {icon}
      <h1 className={cn("min-w-0 grow truncate", icon && "pl-1", !parent && "text-xs")}>{title}</h1>
      {children}
    </header>
  );
}

/** The scrolling part of a screen */
export function Scroll({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <main className="min-h-0 grow overflow-y-auto overscroll-contain">
      {/* A pixel taller than the screen, so a short list still moves under the finger and springs back */}
      <div className={cn("min-h-[calc(100%+1px)]", className)}>{children}</div>
    </main>
  );
}

export function Empty({ text }: { text: string }) {
  return <p className="px-4 py-3 text-xs leading-relaxed text-muted-foreground">{text}</p>;
}

/** Above a part of a list, as the sidebar names its groups */
export function Heading({ children }: { children: React.ReactNode }) {
  return <h2 className="mt-1 flex h-7 items-center px-2 text-xs text-muted-foreground">{children}</h2>;
}

const CLOSE_AFTER = 80;

/** Everything that opens over a screen: menus, choices and details. It comes from the bottom and can be pulled away */
export function Sheet({ title, open, onClose, children }: { title: string; open: boolean; onClose: () => void; children: React.ReactNode }) {
  const t = useT();
  const sheet = useRef<HTMLDivElement>(null);
  const from = useRef<number | null>(null);
  const pull = (by: number) => {
    if (sheet.current) sheet.current.style.transform = by > 0 ? `translateY(${by}px)` : "";
  };
  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="remote-scrim fixed inset-0 z-50 bg-scrim" />
        <Dialog.Content
          ref={sheet}
          aria-describedby={undefined}
          className="remote-sheet fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[85%] max-w-xl flex-col rounded-t-xl border-t bg-popover text-sm text-popover-foreground shadow-md outline-none"
        >
          <div
            className="shrink-0 touch-none border-b"
            onTouchStart={(e) => (from.current = e.touches[0].clientY)}
            onTouchMove={(e) => from.current !== null && pull(e.touches[0].clientY - from.current)}
            onTouchCancel={() => pull(0)}
            onTouchEnd={(e) => {
              const by = from.current === null ? 0 : e.changedTouches[0].clientY - from.current;
              from.current = null;
              if (by > CLOSE_AFTER) onClose();
              else pull(0);
            }}
          >
            <div className="mx-auto mt-1.5 h-1 w-9 rounded-sm bg-muted-foreground/50" aria-hidden />
            <div className="flex h-10 items-center pr-1 pl-3">
              <Dialog.Title className="min-w-0 grow truncate text-xs font-medium text-muted-foreground">{title}</Dialog.Title>
              <Dialog.Close asChild>
                <IconButton Icon={X} label={t("remote.close")} />
              </Dialog.Close>
            </div>
          </div>
          <div className="min-h-0 overflow-y-auto overscroll-contain p-1 pb-[calc(env(safe-area-inset-bottom)+0.5rem)]">{children}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** One thing to press in a sheet, like a menu's row. `on`: it is one of several to choose from, and whether it is chosen */
export function SheetRow({
  icon,
  label,
  detail,
  on,
  disabled,
  onClick,
}: {
  icon?: React.ReactNode;
  label: React.ReactNode;
  detail?: string | null;
  on?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      onClick={onClick}
      className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent active:bg-accent disabled:opacity-40"
    >
      {icon}
      <span className="flex min-w-0 grow flex-col">
        <span className="wrap-anywhere">{label}</span>
        {detail && <span className="text-xs leading-relaxed wrap-anywhere text-muted-foreground">{detail}</span>}
      </span>
      {on && <Check className="size-3.5 shrink-0" aria-hidden />}
    </button>
  );
}

export function Plus({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="flex shrink-0 gap-1.5 font-mono text-xs tabular">
      <span className="text-working">+{added}</span>
      <span className="text-error">−{removed}</span>
    </span>
  );
}
