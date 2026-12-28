// The parts every screen of the phone's page is made of. They look as the window's do; what is touched is larger
import { Check, ChevronLeft, ChevronRight, Search, X, type LucideIcon } from "lucide-react";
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
        "grid size-11 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent disabled:opacity-40",
        className,
      )}
      {...rest}
    >
      <Icon className={cn("size-[18px]", iconClassName)} aria-hidden />
    </button>
  );
}

/** The top of a screen with something behind it. `onTitle`: what pressing the title does */
export function TopBar({
  title,
  detail,
  icon,
  parent,
  onTitle,
  children,
}: {
  title: string;
  /** A second, quieter line */
  detail?: React.ReactNode;
  icon?: React.ReactNode;
  /** Where its back button leads */
  parent: Route;
  onTitle?: () => void;
  children?: React.ReactNode;
}) {
  const t = useT();
  // The list is beside it
  const back = !(useWide() && parent.page === "home");
  const text = (
    <span className="flex min-w-0 grow flex-col">
      <span className="flex min-w-0 items-center gap-2">
        {icon}
        <span className="min-w-0 truncate font-medium">{title}</span>
      </span>
      {detail && <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">{detail}</span>}
    </span>
  );
  return (
    <header className={cn("flex h-13 shrink-0 items-center border-b bg-card pr-1", back ? "pl-1" : "pl-4")}>
      {back && <IconButton Icon={ChevronLeft} label={t("remote.back")} onClick={() => goBack(parent)} iconClassName="size-6" />}
      <h1 className="flex min-w-0 grow">
        {onTitle ? (
          <button type="button" onClick={onTitle} className="flex min-w-0 rounded-md py-1 pr-2 text-left active:bg-accent">
            {text}
          </button>
        ) : (
          text
        )}
      </h1>
      {children}
    </header>
  );
}

/** The scrolling part of a screen */
export function Scroll({ children, className, ref }: { children: React.ReactNode; className?: string; ref?: React.Ref<HTMLElement> }) {
  return (
    <main ref={ref} className="min-h-0 grow overflow-y-auto overscroll-contain">
      {/* A pixel taller than the screen, so a short list still moves under the finger and springs back */}
      <div className={cn("min-h-[calc(100%+1px)]", className)}>{children}</div>
    </main>
  );
}

/** Nothing to list, and what that means */
export function Empty({ Icon, text, children }: { Icon?: LucideIcon; text: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-3 px-4 py-4 text-muted-foreground">
      {Icon && <Icon className="size-5" aria-hidden />}
      <p className="leading-relaxed">{text}</p>
      {children}
    </div>
  );
}

/** Rows that are on their way, still */
export function Loading({ rows = 6 }: { rows?: number }) {
  const t = useT();
  return (
    <div role="status" aria-label={t("remote.loading")} className="flex flex-col gap-5 px-4 py-4">
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className="flex flex-col gap-2" aria-hidden>
          <span className={cn("h-3.5 rounded-sm bg-muted", ["w-3/5", "w-4/5", "w-2/5"][i % 3])} />
          <span className={cn("h-3 rounded-sm bg-muted/60", ["w-2/5", "w-1/4", "w-1/3"][i % 3])} />
        </span>
      ))}
    </div>
  );
}

/** Above a part of a list, as the sidebar names its groups */
export function Heading({ children }: { children: React.ReactNode }) {
  return <h2 className="mt-1 flex h-9 items-center px-2 text-xs text-muted-foreground">{children}</h2>;
}

/** Rows that belong together. `note`: what they do, when their names do not tell */
export function Rows({ title, note, children }: { title?: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      {title && <h2 className="px-1 text-xs text-muted-foreground">{title}</h2>}
      <div className="divide-y overflow-hidden rounded-xl border bg-card">{children}</div>
      {note && <p className="px-1 text-xs leading-relaxed text-muted-foreground">{note}</p>}
    </section>
  );
}

/** One of them. With `onClick` it is pressed, and with `leads` it opens a page or a list */
export function Row({
  icon,
  label,
  detail,
  value,
  leads = false,
  danger = false,
  disabled,
  onClick,
  children,
}: {
  icon?: React.ReactNode;
  label: React.ReactNode;
  /** Under the label */
  detail?: React.ReactNode;
  /** What it is set to */
  value?: React.ReactNode;
  leads?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  /** At its end, such as a switch */
  children?: React.ReactNode;
}) {
  const inside = (
    <>
      {icon}
      <span className="flex min-w-0 shrink-0 grow flex-col data-value:grow-0" data-value={value !== undefined || undefined}>
        <span className="truncate">{label}</span>
        {detail && <span className="text-xs leading-relaxed text-muted-foreground">{detail}</span>}
      </span>
      {value !== undefined && <span className="flex min-w-0 grow items-center justify-end gap-1.5 text-muted-foreground">{value}</span>}
      {children}
      {leads && <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
    </>
  );
  const look = "flex min-h-12 w-full items-center gap-3 px-3.5 py-2 text-left";
  if (!onClick) return <div className={look}>{inside}</div>;
  return (
    <button type="button" disabled={disabled} onClick={onClick} className={cn(look, "active:bg-accent disabled:opacity-40", danger && "text-error")}>
      {inside}
    </button>
  );
}

export function SearchField({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
  return (
    <label className="flex h-10 items-center gap-2 rounded-lg bg-muted px-2.5">
      <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <input
        type="search"
        enterKeyHint="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        // The list follows each letter: the key only puts the keyboard away
        onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && e.currentTarget.blur()}
        aria-label={label}
        placeholder={label}
        className="h-full min-w-0 grow appearance-none bg-transparent outline-none placeholder:text-muted-foreground"
      />
    </label>
  );
}

const CLOSE_AFTER = 80;
/** Pixels in a millisecond: a flick closes it however short */
const FLICK = 0.5;

/** Everything that opens over a screen: menus, choices and details. It comes from the bottom and can be pulled away */
export function Sheet({ title, open, onClose, children }: { title: string; open: boolean; onClose: () => void; children: React.ReactNode }) {
  const t = useT();
  const sheet = useRef<HTMLDivElement>(null);
  const from = useRef<{ y: number; at: number } | null>(null);
  /** What had the focus: a message being written goes on once the sheet is gone */
  const before = useRef<Element | null>(null);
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
          onOpenAutoFocus={() => (before.current = document.activeElement)}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (before.current instanceof HTMLElement && before.current.isConnected) before.current.focus({ preventScroll: true });
            before.current = null;
          }}
          className="remote-sheet fixed inset-x-0 z-50 mx-auto flex max-w-xl flex-col rounded-t-2xl border-t bg-popover text-sm text-popover-foreground shadow-md outline-none"
        >
          <div
            className="shrink-0 touch-none"
            onTouchStart={(e) => (from.current = { y: e.touches[0].clientY, at: e.timeStamp })}
            onTouchMove={(e) => from.current && pull(e.touches[0].clientY - from.current.y)}
            onTouchCancel={() => pull(0)}
            onTouchEnd={(e) => {
              const start = from.current;
              from.current = null;
              if (!start) return;
              const by = e.changedTouches[0].clientY - start.y;
              if (by > CLOSE_AFTER || (by > 16 && by / (e.timeStamp - start.at) > FLICK)) onClose();
              else pull(0);
            }}
          >
            <div className="mx-auto mt-2 h-1 w-9 rounded-sm bg-muted-foreground/50" aria-hidden />
            <div className="flex h-12 items-center pr-1 pl-4">
              <Dialog.Title className="min-w-0 grow truncate font-medium">{title}</Dialog.Title>
              <Dialog.Close asChild>
                <IconButton Icon={X} label={t("remote.close")} />
              </Dialog.Close>
            </div>
          </div>
          <div className="min-h-0 overflow-y-auto overscroll-contain px-2 pb-[calc(var(--home)+0.75rem)]">{children}</div>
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
  danger = false,
  disabled,
  onClick,
}: {
  icon?: React.ReactNode;
  label: React.ReactNode;
  detail?: string | null;
  on?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex min-h-12 w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-accent active:bg-accent disabled:opacity-40",
        danger && "text-error",
      )}
    >
      {icon}
      <span className="flex min-w-0 grow flex-col">
        <span className="wrap-anywhere">{label}</span>
        {detail && <span className="text-xs leading-relaxed wrap-anywhere text-muted-foreground">{detail}</span>}
      </span>
      {on && <Check className="size-4 shrink-0" aria-hidden />}
    </button>
  );
}

/** A sheet's own buttons: what it is for, and leaving it */
export function SheetButtons({ children }: { children: React.ReactNode }) {
  return <div className="flex gap-2 px-2 pt-3 [&>button]:h-12 [&>button]:grow [&>button]:basis-0 [&>button]:text-sm">{children}</div>;
}

export function Plus({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="flex shrink-0 gap-1.5 font-mono text-xs tabular">
      <span className="text-working">+{added}</span>
      <span className="text-error">−{removed}</span>
    </span>
  );
}
