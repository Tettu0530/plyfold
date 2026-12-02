import { AppWindow } from "lucide-react";
import { useState } from "react";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { cn } from "@/lib/utils";
import { ARTIFACT_LIBRARY_PANE, useStore, visibleSessions } from "@/state/store";
import { Spinner } from "./icons";

const ARTIFACT_ANCHOR = "app:artifacts";

/** The artifact library, as a tab of the focused pane */
export const openArtifactLibrary = async (slot = useStore.getState().focusedPane) =>
  useStore.getState().openArtifact(await api.openArtifactLibrary(), ARTIFACT_ANCHOR, slot);

export function ArtifactLibraryButton() {
  const t = useT();
  const pressed = useStore((s) => visibleSessions(s).includes(ARTIFACT_LIBRARY_PANE));

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const open = async () => {
    setBusy(true);
    setError("");
    try {
      await openArtifactLibrary();
    } catch (problem) {
      setError(String(problem));
    } finally {
      setBusy(false);
    }
  };
  if (!inTauri) return null;
  const label = t("app.artifacts");
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        disabled={busy}
        aria-label={label}
        title={label}
        aria-busy={busy}
        aria-pressed={pressed}
        onClick={() => void open()}
        className={cn(
          "relative flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground",
        )}
      >
        {busy ? <Spinner className="size-4" aria-hidden /> : <AppWindow className="size-4" aria-hidden />}
      </button>
      {error && (
        <p role="alert" className="absolute top-full right-0 z-[60] mt-1 w-64 rounded-lg border bg-popover p-2 text-xs break-words text-error shadow-md">
          {error}
        </p>
      )}
    </div>
  );
}
