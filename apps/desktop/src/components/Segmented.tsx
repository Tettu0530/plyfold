import { cn } from "@/lib/utils";

interface Props<T extends string | number> {
  label: string;
  value: T;
  options: { value: T; label: React.ReactNode; aria?: string; disabled?: boolean; title?: string }[];
  onChange: (v: T) => void;
  className?: string;
}

export function Segmented<T extends string | number>({ label, value, options, onChange, className }: Props<T>) {
  return (
    <div role="radiogroup" aria-label={label} className={cn("relative flex nested-surface-0.5 [--nested-border:0px] bg-muted", className)}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={String(o.value)}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={o.aria}
            title={o.title}
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
            className={cn(
              "relative z-0 flex h-[22px] min-w-[26px] items-center justify-center px-2 text-xs transition-colors",
              on ? "text-foreground" : "text-muted-foreground hover:text-foreground",
              "disabled:pointer-events-none disabled:opacity-40",
            )}
          >
            {on && <span className="absolute inset-0 -z-10 rounded-md bg-background shadow-[0_1px_2px_var(--shadow-color)]" />}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
