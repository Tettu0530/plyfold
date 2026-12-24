import { Inbox } from "./Inbox";
import { Notifications } from "./Notifications";
import { UsageLimitsButton } from "./UsageLimitsButton";

/** The bar along the bottom of the window: what is left of the plans at the left, what waits on the person at the right.
 *  Its lists open upwards */
export function StatusBar() {
  return (
    <footer className="flex h-7 shrink-0 items-center gap-1 border-t bg-sidebar px-4">
      <UsageLimitsButton bar />
      <span className="grow" />
      <Inbox bar />
      <Notifications bar />
    </footer>
  );
}
