// One paired phone or linked computer on the Plyfold Remote screen: what it may do, how it is, and letting it go
import { Check, CircleArrowUp, CircleCheck, CircleSlash, Hourglass, Minus, Monitor, Pencil, Plus, ShieldOff, Smartphone } from "lucide-react";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { currentLang, type MessageKey, useT } from "@/i18n";
import { api } from "@/lib/api";
import { computerOf } from "@/lib/computerMark";
import { computerAddress } from "@/lib/sessionAddress";
import type { RemoteAccess, RemoteStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { showComputer } from "@/state/shownComputer";
import { isBusyStatus, isListedRecord, useStore } from "@/state/store";
import { linkDropped, type LinkStanding, reloadLinks, renameDevice, useDeviceName, useLinks, useLinkStanding } from "@/state/store/links";
import { RenameField } from "./RenameField";
import { Part } from "./Screen";
import { Segmented } from "./Segmented";
import { WarningDialog } from "./WarningDialog";

export type Device = RemoteStatus["devices"][number];

/** How the link with the computer behind a device is */
export function useComputerState(device: string) {
  const pc = useLinks((l) => l.computers.find((c) => c.device === device)?.id);
  return { pc, ...useLinkStanding(pc) };
}

export function ComputerStateIcon({ at, className }: { at: LinkStanding; className?: string }) {
  if (at === "connected") return <CircleCheck className={cn("text-working", className)} aria-hidden />;
  const Icon = at === "waiting" ? Hourglass : at === "version" ? CircleArrowUp : CircleSlash;
  return <Icon className={cn("text-muted-foreground", className)} aria-hidden />;
}

export function DevicePage({ device, onChanged }: { device: Device; onChanged: () => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = (work: Promise<unknown>) => {
    setBusy(true);
    setError(null);
    work
      .then(reloadLinks)
      .then(onChanged)
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };
  const set = (access: RemoteAccess) => act(api.remoteSetAccess(device.id, access));
  const remove = () => {
    linkDropped(device.id);
    act(api.remoteUnpair(device.id));
  };
  return (
    <>
      <DeviceHeading device={device} onRenamed={onChanged} />
      {!device.approved ? (
        <Waiting device={device} busy={busy} onApprove={set} onRefuse={remove} />
      ) : (
        <>
          {device.computer ? <Computer device={device} /> : <Phone device={device} busy={busy} onAccess={set} />}
          <Remove device={device} busy={busy} onRemove={remove} />
        </>
      )}
      {error && (
        <p role="alert" className="text-xs whitespace-pre-wrap text-error">
          {error}
        </p>
      )}
    </>
  );
}

function DeviceHeading({ device, onRenamed }: { device: Device; onRenamed: () => Promise<void> }) {
  const t = useT();
  const name = useDeviceName(device);
  const [renaming, setRenaming] = useState(false);
  const Icon = device.computer ? Monitor : Smartphone;
  return (
    <div className="flex h-7 items-center gap-2">
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      {renaming ? (
        <RenameField
          name={name}
          label={t("remote.deviceName")}
          onSave={(next) => renameDevice(device.id, next).then(onRenamed)}
          onClose={() => setRenaming(false)}
          className="max-w-72"
        />
      ) : (
        <>
          <h2 className="min-w-0 truncate text-base font-medium">{name}</h2>
          <button
            type="button"
            aria-label={t("remote.rename", { name })}
            title={t("sessionMenu.rename")}
            onClick={() => setRenaming(true)}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Pencil className="size-3.5" aria-hidden />
          </button>
        </>
      )}
    </div>
  );
}

/** It entered the code: let it in, with what it may do chosen first, or not */
function Waiting({ device, busy, onApprove, onRefuse }: { device: Device; busy: boolean; onApprove: (access: RemoteAccess) => void; onRefuse: () => void }) {
  const t = useT();
  const name = useDeviceName(device);
  const [access, setAccess] = useState<RemoteAccess>("view");
  return (
    <>
      <p>{t(device.computer ? "remote.pcAsks" : "remote.phoneAsks", { name })}</p>
      {device.computer ? (
        <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.pcApproveComputer")}</p>
      ) : (
        <Access value={access} onChange={setAccess} />
      )}
      <div className="flex gap-2">
        <Button size="sm" disabled={busy} onClick={() => onApprove(device.computer ? "full" : access)}>
          <Check aria-hidden />
          {t("remote.approve")}
        </Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={onRefuse}>
          {t("remote.refuse")}
        </Button>
      </div>
    </>
  );
}

const ABILITIES: { text: MessageKey; from: RemoteAccess | null }[] = [
  { text: "remote.canRead", from: "view" },
  { text: "remote.canNotify", from: "view" },
  { text: "remote.canSend", from: "operate" },
  { text: "remote.canAnswer", from: "operate" },
  { text: "remote.canManage", from: "operate" },
  { text: "remote.canGit", from: "full" },
  { text: "remote.cannot", from: null },
];

const LEVELS: { value: RemoteAccess; label: MessageKey }[] = [
  { value: "view", label: "remote.stateView" },
  { value: "operate", label: "remote.stateOperate" },
  { value: "full", label: "remote.stateFull" },
];
const levelOf = (access: RemoteAccess) => LEVELS.findIndex((l) => l.value === access);
/** What a phone's access is called */
export const accessLabel = (access: RemoteAccess) => LEVELS[levelOf(access)].label;

/** What a phone may do: the choice, and what it comes to. Full access is given only after a warning */
function Access({ value, disabled, onChange }: { value: RemoteAccess; disabled?: boolean; onChange: (access: RemoteAccess) => void }) {
  const t = useT();
  const [asking, setAsking] = useState(false);
  return (
    <section aria-label={t("remote.accessTitle")} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-medium">{t("remote.accessTitle")}</h3>
        <Segmented<RemoteAccess>
          label={t("remote.accessTitle")}
          value={value}
          onChange={(v) => v !== value && (v === "full" ? setAsking(true) : onChange(v))}
          options={LEVELS.map((l) => ({ value: l.value, label: <span className="px-1.5">{t(l.label)}</span>, disabled }))}
        />
      </div>
      <ul className="m-0 flex list-none flex-col gap-2 p-0 text-xs">
        {ABILITIES.map(({ text, from }) => {
          const can = from !== null && levelOf(value) >= levelOf(from);
          const Icon = can ? Check : Minus;
          return (
            <li key={text} className={cn("flex items-start gap-2", !can && "text-muted-foreground")}>
              <Icon className="mt-px size-3.5 shrink-0" role="img" aria-label={t(can ? "remote.allowed" : "remote.notAllowed")} />
              {t(text)}
            </li>
          );
        })}
      </ul>
      {value !== "view" && <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.operateRisk")}</p>}
      {asking && (
        <WarningDialog
          title={t("remote.fullTitle")}
          body={t("remote.fullBody")}
          points={[t("remote.fullOthers"), t("remote.fullLost")]}
          action={t("remote.fullAllow")}
          Icon={ShieldOff}
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            onChange("full");
          }}
        />
      )}
    </section>
  );
}

function Facts({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="m-0 grid grid-cols-[minmax(7rem,max-content)_minmax(0,1fr)] gap-x-6 gap-y-2 text-xs">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="m-0 min-w-0 break-words tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const useDay = (timeStyle?: "short") => useMemo(() => new Intl.DateTimeFormat(currentLang(), { dateStyle: "medium", timeStyle }), [timeStyle]);

function Phone({ device, busy, onAccess }: { device: Device; busy: boolean; onAccess: (access: RemoteAccess) => void }) {
  const t = useT();
  const day = useDay();
  const time = useDay("short");
  return (
    <>
      <Facts
        rows={[
          [t("remote.lastSeenLabel"), time.format(device.last_seen)],
          [t("remote.notifications"), t(device.notifies ? "remote.on" : "remote.off")],
          [t("remote.pairedOn"), day.format(device.created_at)],
        ]}
      />
      <div className="border-t pt-6">
        <Access value={device.access} disabled={busy} onChange={onAccess} />
      </div>
    </>
  );
}

function Computer({ device }: { device: Device }) {
  const t = useT();
  const day = useDay();
  const name = useDeviceName(device);
  const { pc, at, text } = useComputerState(device.id);
  const address = useLinks((l) => l.computers.find((c) => c.id === pc)?.address);
  const records = useStore((s) => s.records);
  const there = useMemo(() => Object.values(records).filter((r) => !!pc && computerOf(r.id) === pc && isListedRecord(r)), [records, pc]);
  const working = there.filter((r) => isBusyStatus(r.status)).length;
  const start = () => {
    showComputer(pc ?? null);
    useStore.getState().newDraft(undefined, undefined, true, pc);
  };
  return (
    <>
      <div className="flex flex-col gap-2">
        <p role="status" className="flex items-center gap-2">
          <ComputerStateIcon at={at} className="size-4 shrink-0" />
          {text}
        </p>
        {at === "waiting" && <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.pcApproveThereHint", { name })}</p>}
        {at === "away" && <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.awayHint")}</p>}
      </div>
      <Facts
        rows={[
          ...(at === "connected"
            ? ([
                [
                  t("remote.sessions"),
                  <span key="n" className="flex gap-3">
                    <span>{there.length}</span>
                    {working > 0 && <span className="text-muted-foreground">{t("remote.working", { count: working })}</span>}
                  </span>,
                ],
              ] satisfies [string, React.ReactNode][])
            : []),
          ...(address
            ? ([[t("remote.address"), <span className="font-mono break-all select-text">{address}</span>]] satisfies [string, React.ReactNode][])
            : []),
          [t("remote.pairedOn"), day.format(device.created_at)],
        ]}
      />
      {at === "connected" && (
        <Button size="sm" className="self-start" onClick={start}>
          <Plus aria-hidden />
          {t("sidebar.newSessionOn", { name })}
        </Button>
      )}
      <Part title={t("remote.accessTitle")}>
        <div className="-mt-2 flex flex-col gap-2 text-xs leading-relaxed text-muted-foreground">
          <p>{t("remote.mutual", { name })}</p>
          {at === "connected" && <p>{t("remote.pcDoneHint", { address: computerAddress(name) })}</p>}
        </div>
      </Part>
    </>
  );
}

function Remove({ device, busy, onRemove }: { device: Device; busy: boolean; onRemove: () => void }) {
  const t = useT();
  const name = useDeviceName(device);
  const [asking, setAsking] = useState(false);
  return (
    <div className="flex flex-col items-start gap-3 border-t pt-6">
      {asking && <p className="text-xs leading-relaxed">{t(device.computer ? "remote.unlinkAsk" : "remote.unpairAsk", { name })}</p>}
      <div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={busy} className="text-error hover:text-error" onClick={() => (asking ? onRemove() : setAsking(true))}>
          {t("remote.remove")}
        </Button>
        {asking && (
          <Button variant="ghost" size="sm" autoFocus onClick={() => setAsking(false)}>
            {t("common.cancel")}
          </Button>
        )}
      </div>
    </div>
  );
}
