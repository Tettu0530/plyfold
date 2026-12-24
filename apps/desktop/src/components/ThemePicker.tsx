// Settings → Appearance: the color themes as small samples, each drawn with its own colors (data-theme, see themes.css).
import { Check } from "lucide-react";
import { useRef } from "react";

import { useT, type MessageKey } from "@/i18n";
import { THEMES, type ThemeId, type ThemeSetting } from "@/lib/theme";
import { cn } from "@/lib/utils";

const OPTIONS: ThemeSetting[] = ["system", ...THEMES.map((t) => t.id)];
export const themeLabel = (id: ThemeSetting) => `settings.theme_${id}` as MessageKey;

/** A window in miniature: the sidebar, two lines of a conversation and the input */
function Sample({ theme, className }: { theme: ThemeId; className?: string }) {
  return (
    <span data-theme={theme} className={cn("absolute inset-0 flex bg-background", className)}>
      <span className="flex w-1/4 shrink-0 flex-col gap-1 border-r border-border bg-sidebar p-1.5">
        <span className="h-1 rounded-sm bg-foreground/70" />
        <span className="h-1 w-3/4 rounded-sm bg-muted-foreground/60" />
      </span>
      <span className="flex min-w-0 grow flex-col gap-1 p-1.5">
        <span className="h-2 w-1/2 self-end rounded-sm bg-muted" />
        <span className="h-1 w-4/5 rounded-sm bg-foreground/80" />
        <span className="h-1 w-3/5 rounded-sm bg-muted-foreground/70" />
        <span className="mt-auto flex h-3 items-center justify-end rounded-sm border border-input bg-card px-0.5">
          <span className="size-1.5 rounded-[2px] bg-primary" />
        </span>
      </span>
    </span>
  );
}

export function ThemePicker({ value, onChange }: { value: ThemeSetting; onChange: (theme: ThemeSetting) => void }) {
  const t = useT();
  const group = useRef<HTMLDivElement>(null);
  const move = (e: React.KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = (OPTIONS.indexOf(value) + step + OPTIONS.length) % OPTIONS.length;
    onChange(OPTIONS[next]);
    group.current?.querySelectorAll<HTMLElement>("[role=radio]")[next]?.focus();
  };
  return (
    <div
      ref={group}
      role="radiogroup"
      aria-label={t("settings.theme")}
      onKeyDown={move}
      className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-3"
    >
      {OPTIONS.map((id) => {
        const on = id === value;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(id)}
            className={cn("group flex flex-col gap-1.5 rounded-lg text-left text-xs", on ? "text-foreground" : "text-muted-foreground hover:text-foreground")}
          >
            <span
              aria-hidden
              className={cn(
                "relative block h-20 w-full overflow-hidden rounded-lg border",
                on ? "border-foreground ring-1 ring-foreground" : "group-hover:border-muted-foreground",
              )}
            >
              {id === "system" ? (
                <>
                  <Sample theme="light" />
                  <Sample theme="dark" className="[clip-path:polygon(100%_0,100%_100%,0_100%)]" />
                </>
              ) : (
                <Sample theme={id} />
              )}
            </span>
            <span className="flex h-4 items-center gap-1 px-0.5">
              <span className="truncate">{t(themeLabel(id))}</span>
              {on && <Check className="size-3.5 shrink-0" aria-hidden />}
            </span>
          </button>
        );
      })}
    </div>
  );
}
