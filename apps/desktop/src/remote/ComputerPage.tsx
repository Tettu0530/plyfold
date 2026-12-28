import { Gauge, KeyRound, Trash2, Unplug } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { computerName, removeComputer, useGo, type Computer } from "./computers";
import type { Feed } from "./feed";
import { useManages } from "./manage";
import { go, goBack } from "./nav";
import { leave } from "./push";
import { stateOf } from "./SettingsScreen";
import { Empty, Row, Rows, Scroll, Sheet, SheetButtons, TopBar } from "./ui";

const ICON = "size-[18px] shrink-0";
const QUIET = `${ICON} text-muted-foreground`;

/** One of the computers this phone is paired with */
export function ComputerPage({ computer, feed }: { computer: Computer | undefined; feed: Feed }) {
  const t = useT();
  const goTo = useGo();
  const manages = useManages();
  const [removing, setRemoving] = useState(false);
  if (!computer)
    return (
      <>
        <TopBar title="" parent={{ page: "home" }} />
        <Empty text={t("remote.stateUnpaired")} />
      </>
    );
  const name = computerName(computer);
  return (
    <>
      <TopBar title={name} parent={{ page: "home" }} />
      <Scroll className="flex flex-col gap-7 px-4 pt-5 pb-[calc(var(--home)+1.5rem)]">
        <Rows note={t("remote.accessHint")}>
          <Row label={t("remote.state")} value={<span className="text-right">{t(stateOf(feed))}</span>} />
          <Row label={t("remote.address")} value={<span className="truncate font-mono text-xs select-text">{computer.id || location.host}</span>} />
          {feed.version && <Row label={t("remote.version")} value={<span className="font-mono text-xs tabular">{feed.version}</span>} />}
        </Rows>
        {manages && (
          <Rows>
            <Row icon={<Gauge className={QUIET} aria-hidden />} label={t("quota.title")} leads onClick={() => goTo({ page: "usage" })} />
            <Row icon={<Trash2 className={QUIET} aria-hidden />} label={t("sidebar.trash")} leads onClick={() => goTo({ page: "trash" })} />
          </Rows>
        )}
        {/* The page itself is from the first one */}
        {(computer.id || feed.phase === "unpaired") && (
          <Rows>
            {feed.phase === "unpaired" && (
              <Row
                icon={<KeyRound className={QUIET} aria-hidden />}
                label={t("remote.pair")}
                leads
                onClick={() => go({ page: "pair", computer: computer.id })}
              />
            )}
            {computer.id && (
              <Row danger icon={<Unplug className={ICON} aria-hidden />} label={t("remote.removeComputer", { name })} onClick={() => setRemoving(true)} />
            )}
          </Rows>
        )}
      </Scroll>
      <Sheet title={t("remote.removeComputer", { name })} open={removing} onClose={() => setRemoving(false)}>
        <p className="px-2 leading-relaxed text-muted-foreground">{t("remote.removeHint")}</p>
        <SheetButtons>
          <Button type="button" variant="outline" onClick={() => setRemoving(false)}>
            {t("sessionMenu.cancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={() => {
              setRemoving(false);
              removeComputer(computer.id);
              void leave(computer.id);
              goBack({ page: "home" });
            }}
          >
            {t("remote.removeAction")}
          </Button>
        </SheetButtons>
      </Sheet>
    </>
  );
}
