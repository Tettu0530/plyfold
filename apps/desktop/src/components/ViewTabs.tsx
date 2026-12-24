// The views open in the title bar (proof of concept): each tab is a pane layout, named after the sessions in it
import { X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";

import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { isAsking, isDraft, isResting, useStore, type State } from "@/state/store";
import { viewNames, type ViewTab } from "@/state/viewTabs";
import { ProviderLogo, StatusIcon } from "./icons";

const namesOf = (s: State, tab: ViewTab) => viewNames(tab.view ?? s);

function Name({ id }: { id: string }) {
  const t = useT();
  const record = useStore((s) => s.records[id]);
  const asking = useStore((s) => isAsking(s.sessions[id]));
  const resting = useStore((s) => isResting(s.sessions[id]));
  const unread = useStore((s) => !!s.unread[id]);
  if (!record) return <span className="truncate">{isDraft(id) ? t("draft.title") : t("pane.preview")}</span>;
  // An idle session needs no icon of its own: only what is running or waiting shows
  const busy = !["idle", "closed", "suspended"].includes(record.status);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <ProviderLogo agent={record.agent} className="size-3.5 shrink-0" />
      <span className={cn("truncate", unread && "text-foreground")}>{record.title}</span>
      {busy && <StatusIcon status={record.status} chat={record.chat} asking={asking} resting={resting} className="size-3" />}
    </span>
  );
}

function View({ tab }: { tab: ViewTab }) {
  const t = useT();
  const names = useStore(useShallow((s) => namesOf(s, tab)));
  const title = useStore((s) =>
    namesOf(s, tab)
      .map((id) => s.records[id]?.title ?? t("draft.title"))
      .join(", "),
  );
  const current = tab.view === null;
  const close = () => useStore.getState().closeView(tab.id);
  return (
    <div
      data-view-tab={tab.id}
      data-current={current}
      className={cn(
        "group flex h-7 max-w-80 min-w-24 shrink items-center rounded-md text-xs",
        current ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
      )}
    >
      <button
        type="button"
        aria-current={current ? "true" : undefined}
        title={title}
        onClick={() => useStore.getState().showView(tab.id)}
        onAuxClick={(e) => e.button === 1 && close()}
        className="flex h-full min-w-0 grow items-center gap-2 rounded-md pl-2"
      >
        {names.slice(0, 3).map((id, i) => (
          <span key={id} className={cn("flex min-w-0 items-center", i > 0 && "border-l pl-2")}>
            <Name id={id} />
          </span>
        ))}
        {names.length > 3 && <span className="shrink-0 font-mono">+{names.length - 3}</span>}
      </button>
      <button
        type="button"
        aria-label={t("app.closeView", { title })}
        onClick={close}
        className={cn(
          "mx-0.5 flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent focus-visible:opacity-100",
          !current && "opacity-0 group-hover:opacity-100",
        )}
      >
        <X className="size-3" aria-hidden />
      </button>
    </div>
  );
}

export function ViewTabs() {
  const t = useT();
  const tabs = useStore((s) => s.viewTabs);
  return (
    <nav data-tauri-drag-region aria-label={t("app.views")} className="flex h-full min-w-0 items-center gap-1 overflow-x-auto px-2 [scrollbar-width:none]">
      {tabs.map((tab) => (
        <View key={tab.id} tab={tab} />
      ))}
    </nav>
  );
}
