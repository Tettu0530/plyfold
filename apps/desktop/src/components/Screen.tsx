// What Settings, Repositories, Plyfold Remote and Plugins share: the frame that covers the area beside the rail, and
// the rows and parts settings are laid out in
import { ChevronLeft } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { useT } from "@/i18n";
import type { AppSettings } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { Keys } from "./Keys";

/** A row in the list at a screen's left */
export const LIST_ITEM = "flex w-full gap-2 rounded-md px-2 text-left hover:bg-accent";

/** A screen over the panes, with the way back at the top. Esc goes back too */
export function Screen({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const t = useT();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div role="dialog" aria-label={title} className="absolute inset-0 z-40 flex flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b pr-3 pl-2">
        <button
          type="button"
          onClick={onClose}
          className="flex h-7 items-center gap-1 rounded-lg pr-2 pl-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ChevronLeft className="size-4" aria-hidden />
          {t("settings.back")}
          <Keys keys={["esc"]} />
        </button>
        <span className="text-muted-foreground">/</span>
        <span className="font-medium">{title}</span>
      </div>
      {children}
    </div>
  );
}

/** Saves a changed setting at once, and says why when it could not */
export function useChangeSetting() {
  const save = useStore((s) => s.saveSettings);
  const [error, setError] = useState<string | null>(null);
  const change = useCallback(
    (patch: Partial<AppSettings>) => {
      setError(null);
      save(patch).catch((e) => setError(String(e)));
    },
    [save],
  );
  return { change, error, setError };
}

export function SaveError({ error }: { error: string | null }) {
  const t = useT();
  return error ? <p className="text-xs whitespace-pre-wrap text-error">{t("settings.saveFailed", { error })}</p> : null;
}

/** A titled part of a section that holds more than one subject */
export function Part({ title, detail, children }: { title: string; detail?: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-5 border-t pt-6 first:border-t-0 first:pt-0">
      <div className="flex flex-col gap-1">
        <h3 className="font-medium">{title}</h3>
        {detail && <p className="text-xs leading-relaxed text-muted-foreground">{detail}</p>}
      </div>
      {children}
    </section>
  );
}

export function Row({ label, detail, htmlFor, children }: { label: string; detail?: React.ReactNode; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className={cn("flex gap-6", detail ? "items-start" : "items-center")}>
      <div className="flex min-w-0 grow flex-col gap-1">
        <label htmlFor={htmlFor} className="font-medium">
          {label}
        </label>
        {detail && <div className="text-xs leading-relaxed text-muted-foreground">{detail}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
