import { Monitor, Plus, X } from "lucide-react";
import { useState } from "react";

import { ThemePicker } from "@/components/ThemePicker";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useT, type MessageKey } from "@/i18n";
import type { ThemeSetting } from "@/lib/theme";
import { computerName, removeComputer, type Computer } from "./computers";
import type { Feed } from "./feed";
import { changeTheme, savedTheme } from "./look";
import { go } from "./nav";
import { leave, type usePush } from "./push";
import { IconButton, Scroll } from "./ui";

/** How things are with a computer, in a few words */
export function stateOf(feed: Feed | undefined): MessageKey {
  switch (feed?.phase) {
    case "live":
      return feed.access === "operate" ? "remote.stateOperate" : "remote.stateView";
    case "offline":
      return "remote.stateOffline";
    case "outdated":
      return "remote.outdated";
    case "unapproved":
      return "remote.awaitingApproval";
    case "unpaired":
      return "remote.stateUnpaired";
    default:
      return "remote.connecting";
  }
}

export function SettingsScreen({
  computers,
  feeds,
  notifications,
}: {
  computers: Computer[];
  feeds: Record<string, Feed>;
  notifications: ReturnType<typeof usePush>;
}) {
  const t = useT();
  const [theme, setTheme] = useState(savedTheme);
  const { push, busy, failed, toggle } = notifications;
  return (
    <Scroll className="flex flex-col gap-7 px-4 pt-2 pb-6">
      <Section title={t("remote.ownComputers")}>
        <ul className="-mx-2">
          {computers.map((c) => (
            <li key={c.id} className="flex min-h-11 items-center gap-2 pl-2">
              <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="flex min-w-0 grow flex-col">
                <span className="truncate">{computerName(c)}</span>
                <span className="text-xs leading-relaxed text-muted-foreground">{t(stateOf(feeds[c.id]))}</span>
              </span>
              {feeds[c.id]?.phase === "unpaired" && (
                <Button variant="outline" className="h-9" onClick={() => go({ page: "pair", computer: c.id })}>
                  {t("remote.pair")}
                </Button>
              )}
              {/* The page itself is from the first one */}
              {c.id && (
                <IconButton
                  Icon={X}
                  label={t("remote.removeComputer", { name: computerName(c) })}
                  onClick={() => {
                    if (!confirm(t("remote.removeComputer", { name: computerName(c) }))) return;
                    removeComputer(c.id);
                    void leave(c.id);
                  }}
                />
              )}
            </li>
          ))}
        </ul>
        <Button variant="outline" className="h-10 self-start" onClick={() => go({ page: "add" })}>
          <Plus aria-hidden />
          {t("remote.addComputer")}
        </Button>
        <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.accessHint")}</p>
      </Section>
      <Section title={t("remote.notifications")}>
        {push === "unavailable" ? (
          <p className="leading-relaxed">{t("remote.addToHome")}</p>
        ) : (
          <label className="flex min-h-9 items-center justify-between gap-4 font-medium">
            {t("remote.notifyThis")}
            <Switch checked={push === "on"} disabled={busy || push === "blocked"} onCheckedChange={() => void toggle()} />
          </label>
        )}
        <p className="text-xs leading-relaxed text-muted-foreground">{t(push === "blocked" ? "remote.notifyBlocked" : "remote.notifyHint")}</p>
        {failed && (
          <p role="alert" className="text-xs text-error">
            {t("remote.notifyFailed")}
          </p>
        )}
      </Section>
      <Section title={t("settings.theme")}>
        <ThemePicker
          value={theme}
          onChange={(next: ThemeSetting) => {
            setTheme(next);
            changeTheme(next);
          }}
        />
      </Section>
    </Scroll>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-base font-medium">{title}</h2>
      {children}
    </section>
  );
}
