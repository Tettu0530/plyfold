// What the app says for a moment, over whatever screen is open: that something was done, with a way back, or that it was not
import { X } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";

import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import type { Failure } from "./send";
import { IconButton } from "./ui";

interface Note {
  failure?: Failure;
  text?: string;
  undo?: () => void;
}

const NOTE_MS = 8000;
const listeners = new Set<() => void>();
let shown: Note | null = null;

const change = (next: Note | null) => {
  shown = next;
  listeners.forEach((listener) => listener());
};

/** Say why something was not done. Null: it was, and what an earlier try left can go */
export const tell = (failure: Failure | null) => {
  if (failure) change({ failure });
  else if (shown?.failure) change(null);
};

export const note = (text: string, undo?: () => void) => change({ text, undo });

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Where nothing to press is under it: at the top over the message box, and above the tabs or another bar */
const PLACE = { top: "top-16", bar: "bottom-20", bottom: "bottom-[calc(var(--home)+0.75rem)]" };

export function Notes({ at }: { at: keyof typeof PLACE }) {
  const t = useT();
  const now = useSyncExternalStore(subscribe, () => shown);
  useEffect(() => {
    if (!now) return;
    const timer = setTimeout(() => shown === now && change(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [now]);
  if (!now) return null;
  return (
    <div
      role={now.failure ? "alert" : "status"}
      className={cn(
        "remote-note absolute inset-x-3 z-40 mx-auto flex min-h-12 max-w-md items-center rounded-lg border bg-popover pl-3.5 text-xs text-popover-foreground shadow-md",
        PLACE[at],
      )}
    >
      <p className="min-w-0 grow py-2.5 leading-relaxed wrap-anywhere">
        {now.failure ? t(`remote.${now.failure.reason}`, { error: now.failure.message }) : now.text}
      </p>
      {now.undo && (
        <button
          type="button"
          onClick={() => {
            now.undo!();
            change(null);
          }}
          className="h-11 shrink-0 rounded-md px-3 font-medium active:bg-accent"
        >
          {t("remote.undo")}
        </button>
      )}
      <IconButton Icon={X} label={t("remote.close")} onClick={() => change(null)} />
    </div>
  );
}
