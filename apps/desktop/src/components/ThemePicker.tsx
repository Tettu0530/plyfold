// Settings → Appearance: the color themes as small samples, each drawn with its own colors (data-theme, see themes.css).
import { Check } from "lucide-react";
import { useRef } from "react";

import { useT, type MessageKey } from "@/i18n";
import { THEMES, themeStyle, usePluginThemes, type BuiltInTheme, type ThemeId, type ThemeSetting } from "@/lib/theme";
import type { PluginInfo } from "@/lib/types";
import { cn } from "@/lib/utils";

const BUILT_IN = ["system", ...THEMES.map((t) => t.id)] as const;
const builtInLabel = (id: "system" | BuiltInTheme) => `settings.theme_${id}` as MessageKey;

/** A window in miniature: the sidebar, two lines of a conversation and the input. `colors`: a plugin theme's */
function Sample({ theme, colors, className }: { theme: ThemeId; colors?: Record<string, string>; className?: string }) {
  return (
    <span data-theme={theme} style={themeStyle(colors)} className={cn("absolute inset-0 flex bg-background", className)}>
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
  const plugins = usePluginThemes();
  const options: { id: ThemeSetting; label: string; title?: string; colors?: Record<string, string> }[] = [
    ...BUILT_IN.map((id) => ({ id, label: t(builtInLabel(id)) })),
    ...plugins.map((p) => ({ id: p.id, label: p.name, title: t("settings.themeFrom", { plugin: p.plugin }), colors: p.colors })),
  ];
  // -1 when the theme's plugin was removed; the app shows Dark then
  const at = options.findIndex((o) => o.id === value);
  const move = (e: React.KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = (Math.max(at, 0) + step + options.length) % options.length;
    onChange(options[next].id);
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
      {options.map(({ id, label, title, colors }, i) => {
        const on = i === at;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={on}
            title={title}
            tabIndex={i === Math.max(at, 0) ? 0 : -1}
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
                <Sample theme={id} colors={colors} />
              )}
            </span>
            <span className="flex h-4 items-center gap-1 px-0.5">
              <span className="truncate">{label}</span>
              {on && <Check className="size-3.5 shrink-0" aria-hidden />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** The themes a plugin adds, each as a sample with its name */
export function PluginThemeSamples({ plugin: p }: { plugin: PluginInfo }) {
  return (
    <ul className="m-0 flex list-none flex-wrap gap-3 p-0">
      {(p.themes ?? []).map((theme) => (
        <li key={theme.id} className="flex w-24 flex-col gap-1">
          <span aria-hidden className="relative block h-14 overflow-hidden rounded-lg border">
            <Sample theme={`plugin:${p.id}/${theme.id}`} colors={theme.colors} />
          </span>
          <span className="truncate" title={theme.name}>
            {theme.name}
          </span>
        </li>
      ))}
    </ul>
  );
}
