import { Download, Languages, Monitor, Palette, Plus } from "lucide-react";
import { useState } from "react";

import { ThemePicker } from "@/components/ThemePicker";
import { Switch } from "@/components/ui/switch";
import { LANGS, useT, type MessageKey } from "@/i18n";
import type { ThemeSetting } from "@/lib/theme";
import { computerName, type Computer } from "./computers";
import type { Access, FeedSummary } from "./feed";
import { useInstall } from "./install";
import { changeLang, changeTheme, savedLang, savedTheme } from "./look";
import { go } from "./nav";
import type { usePush } from "./push";
import { Row, Rows, Scroll, SheetRow, TopBar } from "./ui";

const STATE: Record<Access, MessageKey> = { view: "remote.stateView", operate: "remote.stateOperate", full: "remote.stateFull" };

/** How things are with a computer, in a few words */
export function stateOf(feed: FeedSummary | undefined): MessageKey {
  switch (feed?.phase) {
    case "live":
      return STATE[feed.access];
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

const ICON = "size-[18px] shrink-0 text-muted-foreground";

export function SettingsScreen({
  computers,
  feeds,
  notifications,
}: {
  computers: Computer[];
  feeds: Record<string, FeedSummary>;
  notifications: ReturnType<typeof usePush>;
}) {
  const t = useT();
  const install = useInstall();
  const { push, busy, failed, toggle } = notifications;
  const lang = savedLang();
  return (
    <Scroll className="flex flex-col gap-7 px-4 pt-1 pb-8">
      <Rows title={t("remote.ownComputers")}>
        {computers.map((c) => (
          <Row
            key={c.id}
            icon={<Monitor className={ICON} aria-hidden />}
            label={computerName(c)}
            detail={t(stateOf(feeds[c.id]))}
            leads
            onClick={() => go({ page: "computer", computer: c.id })}
          />
        ))}
        <Row icon={<Plus className={ICON} aria-hidden />} label={t("remote.addComputer")} leads onClick={() => go({ page: "add" })} />
      </Rows>
      <Rows
        title={t("remote.notifications")}
        note={t(
          push === "unavailable" ? "remote.addToHome" : push === "blocked" ? "remote.notifyBlocked" : failed ? "remote.notifyFailed" : "remote.notifyHint",
        )}
      >
        <label className="flex min-h-12 items-center justify-between gap-4 px-3.5">
          {t("remote.notifyThis")}
          <Switch checked={push === "on"} disabled={busy || push === "blocked" || push === "unavailable"} onCheckedChange={() => void toggle()} />
        </label>
      </Rows>
      <Rows title={t("remote.display")}>
        <Row
          icon={<Palette className={ICON} aria-hidden />}
          label={t("settings.theme")}
          value={t(`settings.theme_${savedTheme()}` as MessageKey)}
          leads
          onClick={() => go({ page: "theme" })}
        />
        <Row
          icon={<Languages className={ICON} aria-hidden />}
          label={t("settings.language")}
          value={LANGS.find((l) => l.value === lang)?.label ?? t("remote.asPhone")}
          leads
          onClick={() => go({ page: "language" })}
        />
        {install && <Row icon={<Download className={ICON} aria-hidden />} label={t("remote.installTitle")} onClick={install} />}
      </Rows>
    </Scroll>
  );
}

export function ThemePage() {
  const t = useT();
  const [theme, setTheme] = useState(savedTheme);
  return (
    <>
      <TopBar title={t("settings.theme")} parent={{ page: "home" }} />
      <Scroll className="px-4 pt-4 pb-[calc(var(--home)+1rem)]">
        <ThemePicker
          value={theme}
          onChange={(next: ThemeSetting) => {
            setTheme(next);
            changeTheme(next);
          }}
        />
      </Scroll>
    </>
  );
}

export function LanguagePage() {
  const t = useT();
  const [lang, setLang] = useState(savedLang);
  const choose = (next: typeof lang) => {
    setLang(next);
    void changeLang(next);
  };
  return (
    <>
      <TopBar title={t("settings.language")} parent={{ page: "home" }} />
      <Scroll className="px-2 pt-2 pb-[calc(var(--home)+1rem)]">
        <SheetRow label={t("remote.asPhone")} on={lang === "auto"} onClick={() => choose("auto")} />
        {LANGS.map((l) => (
          <SheetRow key={l.value} label={<span lang={l.value}>{l.label}</span>} on={lang === l.value} onClick={() => choose(l.value)} />
        ))}
      </Scroll>
    </>
  );
}
