// Plyfold Remote's screen, opened from the rail
import { useT } from "@/i18n";
import { useStore } from "@/state/store";
import { RemoteSettings } from "./RemoteSettings";
import { SaveError, Screen, useChangeSetting } from "./Screen";

export function RemoteView() {
  const t = useT();
  const close = useStore((s) => s.closeRemote);
  const enabled = useStore((s) => s.settings.remote ?? false);
  const { change, error } = useChangeSetting();
  return (
    <Screen title={t("remote.title")} onClose={close}>
      <div className="min-h-0 grow overflow-y-auto">
        <div className="mx-auto flex max-w-[640px] min-w-0 flex-col gap-5 px-6 py-8">
          <RemoteSettings enabled={enabled} onChange={(remote) => change({ remote })} />
          <SaveError error={error} />
        </div>
      </div>
    </Screen>
  );
}
