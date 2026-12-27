// Settings → Connections: turn it on, how to reach this computer from a phone, pairing, and the paired devices
import { ExternalLink, Monitor, RefreshCw, Smartphone } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { PLAIN_TEXT } from "@/lib/fields";
import { age } from "@/lib/format";
import { reloadLinks, useLinks } from "@/state/store/links";
import type { RemoteAccess, RemoteStatus } from "@/lib/types";
import { Spinner } from "./agentLogo";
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
                {showCode ? (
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
            {devices.length === 0 && <p className="text-xs text-muted-foreground">{t("remote.noDevices")}</p>}
            {devices.map((d) => (
              <div key={d.id} className="flex items-center gap-4">
                <span className="grow">{d.name}</span>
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
                <Button variant="outline" size="sm" onClick={() => void api.remoteUnpair(d.id).then(reloadLinks).then(load).catch(fail)}>
                  {t(d.approved ? "remote.remove" : "remote.refuse")}
                </Button>
              </div>
            ))}
            {devices.some((d) => !d.computer) && <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.operateHint")}</p>}
            {devices.some((d) => d.computer && !d.approved) && <p className="text-xs leading-relaxed">{t("remote.pcApproveComputer")}</p>}
          </div>
          {status.address && <AddComputer onAdded={() => void load()} />}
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

/** Link another computer: its address and the code it shows */
function AddComputer({ onAdded }: { onAdded: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open)
    return (
      <Button variant="outline" size="sm" className="self-start" onClick={() => setOpen(true)}>
        <Monitor aria-hidden />
        {t("remote.pcAddComputer")}
      </Button>
    );
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.linkAdd(address, code);
      await reloadLinks();
      setOpen(false);
      setAddress("");
      setCode("");
      onAdded();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const field = "h-8 rounded-md border border-input bg-transparent px-2 font-mono text-xs outline-none focus:border-ring";
  return (
    <form onSubmit={(e) => void add(e)} className="flex flex-col gap-3">
      <h3 className="font-medium">{t("remote.pcAddComputer")}</h3>
      <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.pcAddComputerHint")}</p>
      <div className="flex items-end gap-2">
        <label className="flex min-w-0 grow flex-col gap-1 text-xs">
          {t("remote.pcAddress")}
          <input {...PLAIN_TEXT} autoFocus required value={address} onChange={(e) => setAddress(e.target.value)} placeholder="https://" className={field} />
        </label>
        <label className="flex w-28 flex-col gap-1 text-xs">
          {t("remote.pcCode")}
          <input {...PLAIN_TEXT} required value={code} onChange={(e) => setCode(e.target.value)} className={field} />
        </label>
        <Button type="submit" variant="outline" size="sm" className="h-8" disabled={busy}>
          {busy && <Spinner className="size-3.5" aria-hidden />}
          {t("remote.pcConnect")}
        </Button>
      </div>
      {error && <p className="text-xs text-error">{error}</p>}
    </form>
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
