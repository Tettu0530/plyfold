// What stands in for a conversation that is not read yet. A long one, or one on another computer, takes a while, and
// must not look empty meanwhile
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";

import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { loadSession, useStore } from "@/state/store";
import { Spinner } from "../icons";

/** A short read passes without a word */
const SHOW_AFTER = 200;

/** Reads a session's conversation while `on`, and says how that stands: null once it is there */
export function useReading(id: string, on = true): Reading | null {
  const loaded = useStore((s) => s.sessions[id]?.historyLoaded ?? true);
  const error = useStore((s) => s.sessions[id]?.historyError ?? null);
  // After a failure it waits for the button, or for the computer to come back
  const start = on && !loaded && error === null;
  useEffect(() => {
    if (start) void loadSession(id).catch(console.error);
  }, [start, id]);
  return loaded ? null : { id, error };
}

export interface Reading {
  id: string;
  error: string | null;
}

export function ReadingMessages({ reading, alone }: { reading: Reading; alone: boolean }) {
  const t = useT();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), SHOW_AFTER);
    return () => clearTimeout(timer);
  }, []);
  if (!shown && reading.error === null) return null;
  return (
    <div
      role="status"
      className={cn("flex shrink-0 flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground", alone ? "m-auto" : "mx-auto py-1")}
    >
      {reading.error === null ? (
        <>
          <Spinner className="size-3.5" aria-hidden />
          {t("transcript.reading")}
        </>
      ) : (
        <>
          <span title={reading.error}>{t("transcript.readFailed")}</span>
          <button
            type="button"
            onClick={() => void loadSession(reading.id).catch(console.error)}
            className="flex h-6 items-center gap-1.5 rounded-md px-1.5 text-foreground hover:bg-accent"
          >
            <RefreshCw className="size-3.5" aria-hidden />
            {t("transcript.readAgain")}
          </button>
        </>
      )}
    </div>
  );
}
