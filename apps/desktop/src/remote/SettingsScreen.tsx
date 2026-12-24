import { useState } from "react";

import { ThemePicker } from "@/components/ThemePicker";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import type { ThemeSetting } from "@/lib/theme";
import type { Access } from "./feed";
import { changeTheme, savedTheme } from "./look";
import type { usePush } from "./push";
import { Heading, Scroll } from "./ui";

export function SettingsScreen({ access, known, notifications }: { access: Access; known: boolean; notifications: ReturnType<typeof usePush> }) {
  const t = useT();
  const [theme, setTheme] = useState(savedTheme);
  const { push, busy, failed, toggle } = notifications;
  return (
    <Scroll className="pb-6">
      <Heading>{t("remote.notifications")}</Heading>
      <div className="flex flex-col gap-2 px-4">
        {push === "unavailable" ? (
          <p className="leading-relaxed">{t("remote.addToHome")}</p>
        ) : (
          <label className="flex min-h-11 items-center justify-between gap-4">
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
      </div>
      <Heading>{t("settings.theme")}</Heading>
      <div className="px-4">
        <ThemePicker
          value={theme}
          onChange={(next: ThemeSetting) => {
            setTheme(next);
            changeTheme(next);
          }}
        />
      </div>
      <Heading>{t("remote.thisDevice")}</Heading>
      <p className="px-4 leading-relaxed">{known && t(access === "operate" ? "remote.canOperate" : "remote.viewing")}</p>
    </Scroll>
  );
}
