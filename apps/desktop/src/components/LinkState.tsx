import { Unplug } from "lucide-react";
import { useSyncExternalStore } from "react";

import { useT } from "@/i18n";
import { linkConnected, watchLink } from "@/lib/ipc";

/** In a linked computer's window, beside its name: shown only while it does not answer */
export function LinkState() {
  const t = useT();
  const connected = useSyncExternalStore(watchLink, linkConnected);
  if (connected !== false) return null;
  return (
    <span role="status" className="flex items-center gap-1.5 text-xs whitespace-nowrap text-stalled">
      <Unplug className="size-3.5 shrink-0" aria-hidden />
      {t("remote.linkLost")}
    </span>
  );
}
