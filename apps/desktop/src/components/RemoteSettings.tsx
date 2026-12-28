// What the Plyfold Remote screen holds: turn it on, how to reach this computer from a phone, pairing, and the paired devices
import { Check, ExternalLink, Monitor, Pencil, RefreshCw, Smartphone } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { age } from "@/lib/format";
import { linkDropped, reloadLinks, renameDevice, useLinks } from "@/state/store/links";
import type { RemoteAccess, RemoteStatus } from "@/lib/types";
import { Spinner } from "./agentLogo";
import { LinkWizard } from "./LinkWizard";
import { RenameField } from "./RenameField";
import { CopyButton } from "./pane/MessageActions";

const REFRESH_MS = 3000;

export function RemoteSettings({ enabled, onChange }: { enabled: boolean; onChange: (on: boolean) => void }) {
  const t = useT();
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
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
  // A computer that used the code: the answer to it takes the code's place
  const asking = devices.find((d) => d.computer && !d.approved);
  const listed = devices.filter((d) => d !== asking);
  const computers = useLinks((l) => l.computers);
  const [renaming, setRenaming] = useState<string | null>(null);
  // A computer goes by the name it has in the sidebar
  const nameOf = (d: { id: string; name: string }) => computers.find((c) => c.device === d.id)?.name ?? d.name;
  const fail = (e: unknown) => setError(String(e));
  const getCode = () => void api.remotePair().then((c) => setCode({ ...c, devices: devices.length }), fail);
  // The first phone needs a code in any case. Later ones ask for it
  const first = !!status?.address && status.listening && devices.length === 0;
  const offered = useRef(false);
  useEffect(() => {
    if (!first || offered.current) return;
    offered.current = true;
    api.remotePair().then(
      (c) => setCode({ ...c, devices: 0 }),
      (e) => setError(String(e)),
    );
  }, [first]);
  const set = (id: string, access: RemoteAccess) => void api.remoteSetAccess(id, access).then(load).catch(fail);

  const remove = (id: string) => {
    linkDropped(id);
    void api.remoteUnpair(id).then(reloadLinks).then(load).catch(fail);
  };

  return (
    <>
      <div className="flex items-start gap-6">
        <div className="flex min-w-0 grow flex-col gap-1">
          <div className="flex items-center gap-2">
            <label htmlFor="remote-on" className="font-medium">
              {t("remote.enable")}
            </label>
            <span className="rounded-sm border px-1.5 text-xs text-muted-foreground">{t("remote.beta")}</span>
          </div>
          {!enabled && (
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("remote.enableHint")} {t("remote.certificateNote")}
            </p>
          )}
        </div>
        <Switch id="remote-on" checked={enabled} onCheckedChange={onChange} />
      </div>
      {error && <p className="text-xs text-error">{error}</p>}
      {enabled && status && (
        <>
          {status.error && <p className="text-xs text-error">{t("remote.notListening", { error: status.error })}</p>}
          {!status.address ? (
            <Setup status={status} onCheck={() => void load()} />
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
                {status.warming && (
                  <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Spinner className="size-3.5" aria-hidden />
                    {t("remote.warming")}
                  </p>
                )}
                {asking ? (
                  <div className="flex flex-col gap-2">
                    <p className="font-medium">{t("remote.pcAsks", { name: asking.name })}</p>
                    <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.pcApproveComputer")}</p>
                    <div className="flex gap-2">
                      <Button size="sm" onClick={() => set(asking.id, "full")}>
                        <Check aria-hidden />
                        {t("remote.approve")}
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => remove(asking.id)}>
                        {t("remote.refuse")}
                      </Button>
                    </div>
                  </div>
                ) : showCode ? (
                  <div className="flex flex-col gap-1">
                    <output className="font-mono text-base tracking-widest select-text">{code.code}</output>
                    <p className="text-xs text-muted-foreground">{t("remote.codeHint")}</p>
                  </div>
                ) : (
                  <Button size="sm" className="self-start" disabled={!status.listening} onClick={getCode}>
                    <Smartphone aria-hidden />
                    {t("remote.newCode")}
                  </Button>
                )}
              </div>
            </div>
          )}
          <div className="flex flex-col gap-2">
            <h3 className="font-medium">{t("remote.devices")}</h3>
            {listed.length === 0 && <p className="text-xs text-muted-foreground">{t("remote.noDevices")}</p>}
            {listed.map((d) => (
              <div key={d.id} className="flex items-center gap-4">
                {renaming === d.id ? (
                  <RenameField
                    name={nameOf(d)}
                    label={t("remote.deviceName")}
                    onSave={(name) => renameDevice(d.id, name).then(load)}
                    onClose={() => setRenaming(null)}
                  />
                ) : (
                  <span className="flex min-w-0 grow items-center gap-1">
                    <span className="min-w-0 truncate">{nameOf(d)}</span>
                    <button
                      type="button"
                      aria-label={t("remote.rename", { name: nameOf(d) })}
                      title={t("sessionMenu.rename")}
                      onClick={() => setRenaming(d.id)}
                      className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <Pencil className="size-3.5" aria-hidden />
                    </button>
                  </span>
                )}
                {d.approved && d.computer ? (
                  <ComputerState device={d.id} />
                ) : d.approved ? (
                  <>
                    <span className="text-xs text-muted-foreground tabular-nums">{t("remote.lastSeen", { time: age(d.last_seen) })}</span>
                    <label className="flex items-center gap-2 text-xs">
                      {t("remote.operate")}
                      <Switch checked={d.access === "operate"} onCheckedChange={(on) => set(d.id, on ? "operate" : "view")} />
                    </label>
                  </>
                ) : (
                  <>
                    <span className="text-xs text-permission">{t("remote.awaitingApproval")}</span>
                    <Button variant="outline" size="sm" onClick={() => set(d.id, d.computer ? "full" : "view")}>
                      {t("remote.approve")}
                    </Button>
                  </>
                )}
                <Button variant="outline" size="sm" onClick={() => remove(d.id)}>
                  {t(d.approved ? "remote.remove" : "remote.refuse")}
                </Button>
              </div>
            ))}
            {devices.some((d) => !d.computer) && <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.operateHint")}</p>}
          </div>
          {status.address && (
            <Button variant="outline" size="sm" className="self-start" onClick={() => setAdding(true)}>
              <Monitor aria-hidden />
              {t("remote.pcAddComputer")}
            </Button>
          )}
          {adding && (
            <LinkWizard
              onClose={() => {
                setAdding(false);
                void load();
              }}
            />
          )}
        </>
      )}
    </>
  );
}

/** Whether a linked computer answers, or what keeps it from working */
function ComputerState({ device }: { device: string }) {
  const t = useT();
  const pc = useLinks((l) => l.computers.find((c) => c.device === device)?.id);
  const connected = useLinks((l) => !!pc && l.connected[pc]);
  const state = useLinks((l) => (pc ? l.states[pc] : undefined));
  return (
    <span className="text-xs text-muted-foreground">
      {connected
        ? t("remote.pcConnected")
        : state === "waiting"
          ? t("remote.pcWaitingThere")
          : typeof state === "object"
            ? t(state.version.update_here ? "remote.pcUpdateHere" : "remote.pcUpdateThere", { version: state.version.theirs || "—" })
            : t("remote.pcNotConnected")}
    </span>
  );
}

/** What still stands between the switch and an address. All but these goes by itself */
function Setup({ status, onCheck }: { status: RemoteStatus; onCheck: () => void }) {
  const t = useT();
  const { tailscale, consent, refused } = status;
  if (tailscale === "ready" && !consent && !refused)
    return (
      <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3.5" aria-hidden />
        {t("remote.preparing")}
      </p>
    );
  const page = tailscale === "missing" ? "https://tailscale.com/download" : consent;
  const what =
    tailscale === "missing"
      ? "remote.tailscaleMissing"
      : tailscale === "stopped"
        ? "remote.tailscaleStopped"
        : consent
          ? "remote.consentHint"
          : "remote.refused";
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs leading-relaxed">{t(what)}</p>
      {refused && <pre className="rounded-md border px-3 py-2 font-mono text-xs whitespace-pre-wrap select-text">{refused}</pre>}
      <div className="flex gap-2">
        {page && (
          <Button size="sm" onClick={() => void api.openUrl(page)}>
            <ExternalLink aria-hidden />
            {t(consent ? "remote.consent" : "remote.getTailscale")}
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={onCheck}>
          <RefreshCw aria-hidden />
          {t("remote.check")}
        </Button>
      </div>
    </div>
  );
}
