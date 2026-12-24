import { useState } from "react";

import { ThemePicker } from "@/components/ThemePicker";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import type { ThemeSetting } from "@/lib/theme";
import type { Access } from "./feed";
import { changeTheme, savedTheme } from "./look";
import type { usePush } from "./push";
import { Scroll } from "./ui";

export function SettingsScreen({ access, known, notifications }: { access: Access; known: boolean; notifications: ReturnType<typeof usePush> }) {
  const t = useT();
  const [theme, setTheme] = useState(savedTheme);
  const { push, busy, failed, toggle } = notifications;
  return (
    <Scroll className="flex flex-col gap-7 px-4 pt-2 pb-6">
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
      {known && (
        <Section title={t("remote.thisDevice")}>
          <p className="text-xs leading-relaxed text-muted-foreground">{t(access === "operate" ? "remote.canOperate" : "remote.viewing")}</p>
        </Section>
      )}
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
