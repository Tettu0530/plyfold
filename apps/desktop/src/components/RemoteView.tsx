// Plyfold Remote's screen, opened from the rail: what it is for while it is off, and once on, this computer and the
// devices on the left with the one picked beside them
import { CircleAlert, ExternalLink, Monitor, Plus, RefreshCw, Shield, ShieldCheck, Smartphone, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { RemoteStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { useDeviceName } from "@/state/store/links";
import { Spinner } from "./agentLogo";
import { CopyButton } from "./pane/MessageActions";
import { AddDevice, type Adding } from "./RemoteAdd";
import { ComputerStateIcon, DevicePage, type Device, useComputerState } from "./RemoteDevice";
import { LIST_ITEM, Part, Row, SaveError, Screen, useChangeSetting } from "./Screen";
import { SetupStep, type StepState } from "./SetupStep";

const REFRESH_MS = 3000;

type Picked = { page: "here" } | { page: "add"; what: Adding } | { page: "device"; id: string };

/** Read again and again while on screen: a phone may pair, or Tailscale be set up, at any moment */
function useRemoteStatus(enabled: boolean) {
  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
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
  useEffect(() => {
    if (!enabled) return setStatus(null);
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
  return { status, error, load };
}

export function RemoteView() {
  const t = useT();
  const close = useStore((s) => s.closeRemote);
  const enabled = useStore((s) => s.settings.remote ?? false);
  const { change, error } = useChangeSetting();
  const turn = (remote: boolean) => change({ remote });
  return (
    <Screen title={t("remote.title")} onClose={close}>
      {enabled ? <Remote onTurnOff={() => turn(false)} saveError={error} /> : <Intro onTurnOn={() => turn(true)} saveError={error} />}
    </Screen>
  );
}

function Intro({ onTurnOn, saveError }: { onTurnOn: () => void; saveError: string | null }) {
  const t = useT();
  const points: { Icon: LucideIcon; title: string; text: string }[] = [
    { Icon: Smartphone, title: t("remote.phone"), text: t("remote.introPhone") },
    { Icon: Monitor, title: t("remote.computer"), text: t("remote.introComputer") },
    { Icon: ShieldCheck, title: t("remote.introPrivate"), text: t("remote.introPrivateHint") },
  ];
  return (
    <div className="min-h-0 grow overflow-y-auto">
      <div className="mx-auto flex max-w-[640px] min-w-0 flex-col gap-8 px-6 py-10">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-medium">{t("remote.introTitle")}</h2>
          <Beta />
        </div>
        <ul className="m-0 flex list-none flex-col gap-6 p-0">
          {points.map(({ Icon, title, text }) => (
            <li key={title} className="flex gap-3">
              <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="flex min-w-0 flex-col gap-1">
                <h3 className="font-medium">{title}</h3>
                <p className="text-xs leading-relaxed text-muted-foreground">{text}</p>
              </div>
            </li>
          ))}
        </ul>
        <div className="flex flex-col items-start gap-3 border-t pt-6">
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("remote.introNeeds")} {t("remote.certificateNote")}
          </p>
          <Button size="sm" onClick={onTurnOn}>
            {t("remote.turnOn")}
          </Button>
          <SaveError error={saveError} />
        </div>
      </div>
    </div>
  );
}

function Beta() {
  const t = useT();
  return <span className="rounded-sm border px-1.5 text-xs text-muted-foreground">{t("remote.beta")}</span>;
}

/** What stands between the switch and the first device: it goes on by itself, needs the person, or is done */
function progress(s: RemoteStatus): "ready" | "preparing" | "action" {
  if (s.error || s.refused || s.consent || s.tailscale !== "ready") return "action";
  return s.address && s.listening && !s.warming ? "ready" : "preparing";
}

function Remote({ onTurnOff, saveError }: { onTurnOff: () => void; saveError: string | null }) {
  const t = useT();
  const { status, error, load } = useRemoteStatus(true);
  const [picked, setPicked] = useState<Picked | null>(null);
  const devices = status?.devices ?? [];
  const open = !!status?.address && status.listening;
  const waiting = devices.find((d) => !d.approved);
  // Until something is picked: who waits for an answer, then the first device to add
  const first: Picked = waiting ? { page: "device", id: waiting.id } : open && devices.length === 0 ? { page: "add", what: "phone" } : { page: "here" };
  const gone = (picked?.page === "device" && !devices.some((d) => d.id === picked.id)) || (picked?.page === "add" && !open);
  const at = picked && !gone ? picked : first;
  const device = at.page === "device" ? devices.find((d) => d.id === at.id) : undefined;
  const phones = devices.filter((d) => !d.computer);
  const computers = devices.filter((d) => d.computer);
  const pickDevice = useCallback((id: string) => setPicked({ page: "device", id }), []);
  const row = (d: Device) => <DeviceRow key={d.id} device={d} on={d === device} onPick={() => pickDevice(d.id)} />;
  return (
    <div className="flex min-h-0 grow">
      <nav aria-label={t("remote.title")} className="flex w-64 shrink-0 flex-col gap-4 overflow-y-auto border-r px-2 py-3">
        <HereRow status={status} on={at.page === "here"} onPick={() => setPicked({ page: "here" })} />
        {phones.length > 0 && <Group title={t("remote.phones")}>{phones.map(row)}</Group>}
        {computers.length > 0 && <Group title={t("remote.ownComputers")}>{computers.map(row)}</Group>}
        {open && (
          <button
            type="button"
            aria-current={at.page === "add"}
            onClick={() => setPicked({ page: "add", what: "phone" })}
            className={cn(LIST_ITEM, "h-8 items-center", at.page === "add" ? "bg-accent" : "text-muted-foreground hover:text-foreground")}
          >
            <Plus className="size-4 shrink-0" aria-hidden />
            {t("remote.addDevice")}
          </button>
        )}
      </nav>
      <div key={at.page === "device" ? at.id : at.page} className="min-h-0 min-w-0 grow overflow-y-auto">
        <div className="mx-auto flex max-w-[640px] min-w-0 flex-col gap-6 px-6 py-8">
          {error && (
            <p role="alert" className="text-xs whitespace-pre-wrap text-error">
              {error}
            </p>
          )}
          {!status ? null : device ? (
            <DevicePage
              device={device}
              onChanged={() => {
                // Stay with it once it is let in, also when it was not picked but shown for waiting
                pickDevice(device.id);
                return load();
              }}
            />
          ) : at.page === "add" ? (
            <AddDevice what={at.what} onWhat={(what) => setPicked({ page: "add", what })} status={status} onAdded={pickDevice} />
          ) : (
            <Here status={status} onCheck={() => void load()} onTurnOff={onTurnOff} />
          )}
          <SaveError error={saveError} />
        </div>
      </div>
    </div>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-0.5">
      <h3 className="px-2 pb-1 text-xs text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function ListRow({
  Icon,
  title,
  state,
  mark,
  on,
  onPick,
}: {
  Icon: LucideIcon;
  title: string;
  state: string;
  mark?: React.ReactNode;
  on: boolean;
  onPick: () => void;
}) {
  return (
    <button type="button" aria-current={on} onClick={onPick} className={cn(LIST_ITEM, "items-start py-1.5", on && "bg-accent")}>
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="flex min-w-0 grow flex-col">
        <span className="truncate">{title}</span>
        <span className="truncate text-xs text-muted-foreground">{state}</span>
      </span>
      {mark && <span className="mt-1 shrink-0">{mark}</span>}
    </button>
  );
}

function HereRow({ status, on, onPick }: { status: RemoteStatus | null; on: boolean; onPick: () => void }) {
  const t = useT();
  const at = status ? progress(status) : "preparing";
  return (
    <ListRow
      Icon={Monitor}
      title={t("sidebar.thisComputer")}
      state={t(at === "ready" ? "remote.stateReady" : at === "action" ? "remote.stateAction" : "remote.statePreparing")}
      mark={
        at === "action" ? (
          <CircleAlert className="size-3.5 text-permission" aria-hidden />
        ) : at === "preparing" ? (
          <Spinner className="size-3.5 text-muted-foreground" aria-hidden />
        ) : undefined
      }
      on={on}
      onPick={onPick}
    />
  );
}

function DeviceRow({ device, on, onPick }: { device: Device; on: boolean; onPick: () => void }) {
  const t = useT();
  const name = useDeviceName(device);
  const link = useComputerState(device.id);
  const state = !device.approved
    ? t("remote.awaitingApproval")
    : device.computer
      ? link.text
      : t(device.access === "operate" ? "remote.stateOperate" : "remote.stateView");
  return (
    <ListRow
      Icon={device.computer ? Monitor : Smartphone}
      title={name}
      state={state}
      mark={
        !device.approved ? (
          <Shield className="size-3.5 text-permission" aria-hidden />
        ) : device.computer ? (
          <ComputerStateIcon at={link.at} className="size-3.5" />
        ) : undefined
      }
      on={on}
      onPick={onPick}
    />
  );
}

/** This computer: the switch, what is still to do before a device can connect, and its address */
function Here({ status, onCheck, onTurnOff }: { status: RemoteStatus; onCheck: () => void; onTurnOff: () => void }) {
  const t = useT();
  return (
    <>
      <div className="flex items-center gap-2">
        <h2 className="text-base font-medium">{t("sidebar.thisComputer")}</h2>
        <Beta />
      </div>
      <Row label={t("remote.enable")} htmlFor="remote-on" detail={t("remote.offHint")}>
        <Switch id="remote-on" checked onCheckedChange={(on) => !on && onTurnOff()} />
      </Row>
      {status.error && (
        <p role="alert" className="text-xs text-error">
          {t("remote.notListening", { error: status.error })}
        </p>
      )}
      {progress(status) !== "ready" && <Setup status={status} onCheck={onCheck} />}
      {status.address && (
        <Part title={t("remote.address")} detail={t("remote.addressUse")}>
          <div className="flex items-center gap-1">
            <code className="min-w-0 font-mono text-xs break-all select-text">{status.address}</code>
            <CopyButton text={status.address} />
          </div>
        </Part>
      )}
    </>
  );
}

/** The way from the switch to an address. What does not need the person goes by itself */
function Setup({ status, onCheck }: { status: RemoteStatus; onCheck: () => void }) {
  const t = useT();
  const { tailscale, consent, refused, address, warming } = status;
  const up = tailscale === "ready";
  const allow: StepState = address ? "done" : !up ? "later" : consent || refused ? "action" : "working";
  const again = (
    <Button variant="outline" size="sm" onClick={onCheck}>
      <RefreshCw aria-hidden />
      {t("remote.check")}
    </Button>
  );
  const page = (url: string, label: string) => (
    <Button size="sm" onClick={() => void api.openUrl(url)}>
      <ExternalLink aria-hidden />
      {label}
    </Button>
  );
  return (
    <Part title={t("remote.setup")}>
      <ol className="m-0 flex list-none flex-col gap-5 p-0">
        <SetupStep
          n={1}
          state={up ? "done" : "action"}
          title={t("remote.stepTailscale")}
          detail={up ? undefined : t(tailscale === "missing" ? "remote.tailscaleMissing" : "remote.tailscaleStopped")}
        >
          {!up && (
            <div className="flex gap-2">
              {tailscale === "missing" && page("https://tailscale.com/download", t("remote.getTailscale"))}
              {again}
            </div>
          )}
        </SetupStep>
        <SetupStep
          n={2}
          state={allow}
          title={t("remote.stepAllow")}
          detail={allow === "action" ? t(consent ? "remote.consentHint" : "remote.refused") : allow === "working" ? t("remote.preparing") : undefined}
        >
          {allow === "action" && (
            <>
              {refused && <pre className="rounded-md border px-3 py-2 font-mono text-xs whitespace-pre-wrap select-text">{refused}</pre>}
              <div className="flex gap-2">
                {consent && page(consent, t("remote.consent"))}
                {again}
              </div>
            </>
          )}
        </SetupStep>
        <SetupStep
          n={3}
          state={!address ? "later" : warming ? "working" : "done"}
          title={t("remote.stepCertificate")}
          detail={address && warming ? t("remote.warming") : undefined}
        />
      </ol>
    </Part>
  );
}
