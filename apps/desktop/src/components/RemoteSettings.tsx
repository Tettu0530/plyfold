// Settings → Connections: turn it on, how to reach this computer from a phone, pairing, and the paired devices
import { Monitor, RefreshCw, Smartphone } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { age } from "@/lib/format";
import type { RemoteAccess, RemoteStatus } from "@/lib/types";
import { CopyButton } from "./pane/MessageActions";

const REFRESH_MS = 3000;

export function RemoteSettings({ enabled, onChange }: { enabled: boolean; onChange: (on: boolean) => void }) {
  const t = useT();
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState<{ code: string; expires_at: number; devices: number } | null>(null);
  const load = useCallback(
    () =>
      api.remoteStatus().then(
        (s) => {
          setStatus(s);
          setError(null);
        },
        (e) => setError(String(e)),
      ),
    [],
  );
  // While on screen: a phone may pair, or Tailscale be set up, at any moment
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout>;
    let ended = false;
    const tick = () =>
      void load().finally(() => {
        if (!ended) timer = setTimeout(tick, REFRESH_MS);
      });
    tick();
    return () => {
      ended = true;
      clearTimeout(timer);
    };
  }, [enabled, load]);
  // The code has been used once another device is there
  const devices = status?.devices ?? [];
  const showCode = code && devices.length <= code.devices && code.expires_at > Date.now();
  const fail = (e: unknown) => setError(String(e));
  const set = (id: string, access: RemoteAccess) => void api.remoteSetAccess(id, access).then(load).catch(fail);

  return (
    <>
      <div className="flex items-start gap-6">
        <div className="flex min-w-0 grow flex-col gap-1">
          <label htmlFor="remote-on" className="font-medium">
            {t("remote.enable")}
          </label>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.enableHint")}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.viewOnly")}</p>
        </div>
        <Switch id="remote-on" checked={enabled} onCheckedChange={onChange} />
      </div>
      {error && <p className="text-xs text-error">{error}</p>}
      {enabled && status && (
        <>
          {status.error && <p className="text-xs text-error">{t("remote.notListening", { error: status.error })}</p>}
          {status.tailscale !== "ready" || !status.address ? (
            <div className="flex items-start gap-4">
              <p className="grow text-xs leading-relaxed">{t(status.tailscale === "missing" ? "remote.tailscaleMissing" : "remote.tailscaleStopped")}</p>
              <Button variant="outline" size="sm" onClick={() => void load()}>
                <RefreshCw aria-hidden />
                {t("remote.check")}
              </Button>
            </div>
          ) : !status.serving ? (
            <div className="flex flex-col gap-2">
              <p className="text-xs leading-relaxed">{t("remote.serveHint")}</p>
              <div className="flex items-center gap-2 rounded-md border px-3 py-1">
                <code className="min-w-0 grow truncate font-mono text-xs select-text">{serveCommand(status.port)}</code>
                <CopyButton text={serveCommand(status.port)} />
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.certificateNote")}</p>
            </div>
          ) : (
            <div className="flex items-start gap-6">
              {status.qr && (
                // White around the code whatever the theme: cameras need the contrast
                <img src={`data:image/svg+xml,${encodeURIComponent(status.qr)}`} alt="" className="size-40 shrink-0 rounded-md bg-white" />
              )}
              <div className="flex min-w-0 flex-col gap-3">
                <p className="text-xs leading-relaxed">{t("remote.addressHint")}</p>
                <div className="flex items-center gap-1">
                  <code className="min-w-0 font-mono text-xs break-all select-text">{status.address}</code>
                  <CopyButton text={status.address} />
                </div>
                {showCode ? (
                  <div className="flex flex-col gap-1">
                    <output className="font-mono text-base tracking-widest select-text">{code.code}</output>
                    <p className="text-xs text-muted-foreground">{t("remote.codeHint")}</p>
                  </div>
                ) : (
                  <Button
                    size="sm"
                    className="self-start"
                    disabled={!status.listening}
                    onClick={() => void api.remotePair().then((c) => setCode({ ...c, devices: devices.length }), fail)}
                  >
                    <Smartphone aria-hidden />
                    {t("remote.newCode")}
                  </Button>
                )}
              </div>
            </div>
          )}
          <div className="flex flex-col gap-2">
            <h3 className="font-medium">{t("remote.devices")}</h3>
            {devices.length === 0 && <p className="text-xs text-muted-foreground">{t("remote.noDevices")}</p>}
            {devices.map((d) => (
              <div key={d.id} className="flex items-center gap-4">
                {d.computer ? (
                  <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                ) : (
                  <Smartphone className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                )}
                <span className="min-w-0 grow truncate">{d.name}</span>
                {d.approved ? (
                  <>
                    <span className="text-xs text-muted-foreground tabular-nums">{t("remote.lastSeen", { time: age(d.last_seen) })}</span>
                    {d.computer ? (
                      <span className="text-xs">{t("remote.fullControl")}</span>
                    ) : (
                      <label className="flex items-center gap-2 text-xs">
                        {t("remote.operate")}
                        <Switch checked={d.access === "operate"} onCheckedChange={(on) => set(d.id, on ? "operate" : "view")} />
                      </label>
                    )}
                  </>
                ) : (
                  <>
                    <span className="text-xs text-permission">{t("remote.awaitingApproval")}</span>
                    <Button variant="outline" size="sm" onClick={() => set(d.id, d.computer ? "full" : "view")}>
                      {t(d.computer ? "remote.approveFull" : "remote.approve")}
                    </Button>
                  </>
                )}
                <Button variant="outline" size="sm" onClick={() => void api.remoteUnpair(d.id).then(load).catch(fail)}>
                  {t(d.approved ? "remote.remove" : "remote.refuse")}
                </Button>
              </div>
            ))}
            {devices.some((d) => !d.computer) && <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.operateHint")}</p>}
            {devices.some((d) => d.computer) && <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.fullHint")}</p>}
          </div>
        </>
      )}
    </>
  );
}

const serveCommand = (port: number) => `tailscale serve --bg ${port}`;
