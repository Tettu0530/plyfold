// Adding a device on the Plyfold Remote screen: the steps for a phone, or linking another computer from either side
import { KeyRound, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { RemoteStatus } from "@/lib/types";
import { LinkWizard } from "./LinkWizard";
import { CopyButton } from "./pane/MessageActions";
import { Part } from "./Screen";
import { Segmented } from "./Segmented";
import { SetupStep } from "./SetupStep";

export type Adding = "phone" | "computer";

export function AddDevice({
  what,
  onWhat,
  status,
  onAdded,
}: {
  what: Adding;
  onWhat: (what: Adding) => void;
  status: RemoteStatus;
  /** A device is in the list now, though it may still wait for approval on either side */
  onAdded: (id: string) => void;
}) {
  const t = useT();
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-medium">{t("remote.addDevice")}</h2>
        <Segmented<Adding>
          label={t("remote.addDevice")}
          value={what}
          onChange={onWhat}
          options={[
            { value: "phone", label: <span className="px-1.5">{t("remote.phone")}</span> },
            { value: "computer", label: <span className="px-1.5">{t("remote.computer")}</span> },
          ]}
        />
      </div>
      {what === "phone" ? (
        <Phone status={status} onAdded={onAdded} />
      ) : (
        <LinkWizard onDone={onAdded}>
          <Part title={t("remote.fromThere")} detail={t("remote.fromThereHint")}>
            <PairingCode devices={status.devices} onUsed={onAdded} />
          </Part>
        </LinkWizard>
      )}
    </>
  );
}

function Phone({ status, onAdded }: { status: RemoteStatus; onAdded: (id: string) => void }) {
  const t = useT();
  return (
    <ol className="m-0 flex list-none flex-col gap-6 p-0">
      <SetupStep n={1} title={t("remote.phoneTailscale")} detail={t("remote.phoneTailscaleHint")} />
      <SetupStep n={2} title={t("remote.phoneScan")}>
        <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
          {status.qr && (
            // White around the code whatever the theme: cameras need the contrast
            <img src={`data:image/svg+xml,${encodeURIComponent(status.qr)}`} alt={t("remote.phoneScan")} className="size-40 shrink-0 rounded-md bg-white" />
          )}
          {status.address && (
            <div className="flex min-w-0 items-center gap-1">
              <code className="min-w-0 font-mono text-xs break-all text-muted-foreground select-text">{status.address}</code>
              <CopyButton text={status.address} />
            </div>
          )}
        </div>
      </SetupStep>
      <SetupStep n={3} title={t("remote.phoneHome")} detail={t("remote.phoneHomeHint")} />
      <SetupStep n={4} title={t("remote.phoneCode")}>
        <PairingCode auto devices={status.devices} onUsed={onAdded} />
      </SetupStep>
      <SetupStep n={5} title={t("remote.phoneApproveHere")} detail={t("remote.phoneApproveHereHint")} />
    </ol>
  );
}

/** The six digits another device enters, with the time they have left */
function PairingCode({ auto = false, devices, onUsed }: { auto?: boolean; devices: RemoteStatus["devices"]; onUsed: (id: string) => void }) {
  const t = useT();
  const [code, setCode] = useState<{ code: string; expires_at: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // Who was there before the code: one more has used it
  const known = useRef<ReadonlySet<string>>(new Set());
  const list = useRef(devices);
  list.current = devices;
  const get = useCallback(() => {
    known.current = new Set(list.current.map((d) => d.id));
    api.remotePair().then(
      (c) => {
        setCode(c);
        setNow(Date.now());
        setError(null);
      },
      (e) => setError(String(e)),
    );
  }, []);
  const asked = useRef(false);
  useEffect(() => {
    if (!auto || asked.current) return;
    asked.current = true;
    get();
  }, [auto, get]);
  const used = code && devices.find((d) => !known.current.has(d.id))?.id;
  useEffect(() => {
    if (used) onUsed(used);
  }, [used, onUsed]);
  const left = code ? Math.max(0, Math.ceil((code.expires_at - now) / 1000)) : 0;
  const running = left > 0;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (error)
    return (
      <p role="alert" className="text-xs text-error">
        {error}
      </p>
    );
  if (!code)
    return auto ? null : (
      <Button variant="outline" size="sm" className="self-start" onClick={get}>
        <KeyRound aria-hidden />
        {t("remote.newCode")}
      </Button>
    );
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      {running ? (
        <>
          <output className="rounded-md border border-input px-3 py-1.5 font-mono text-base tracking-[0.3em] tabular-nums select-text">{code.code}</output>
          <span className="text-xs text-muted-foreground tabular-nums">
            {t("remote.codeLeft", { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` })}
          </span>
        </>
      ) : (
        <>
          <span className="text-xs text-muted-foreground">{t("remote.codeExpired")}</span>
          <Button variant="outline" size="sm" onClick={get}>
            <RefreshCw aria-hidden />
            {t("remote.codeAgain")}
          </Button>
        </>
      )}
    </div>
  );
}
