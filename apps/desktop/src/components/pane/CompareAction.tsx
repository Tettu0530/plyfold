import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export function CompareAction({
  icon,
  onClick,
  disabled,
  primary,
  title,
  children,
}: {
  icon?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
  title?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        "flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs disabled:pointer-events-none disabled:opacity-40",
        primary ? "bg-primary text-primary-foreground hover:bg-primary/90" : "border border-input hover:bg-accent",
      )}
    >
      {icon}
      {children}
    </button>
  );
}
