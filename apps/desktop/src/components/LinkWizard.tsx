// Plyfold Remote → Add a computer: choose it, enter the code it shows, wait for the approval there
import { ArrowLeft, Check, Monitor } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { PLAIN_TEXT } from "@/lib/fields";
import { computerAddress } from "@/lib/sessionAddress";
import type { FoundComputer, LinkedComputer } from "@/lib/types";
import { cn } from "@/lib/utils";
import { linkAsked, linkOutcomeSeen, reloadLinks, useLinks } from "@/state/store/links";
import { Spinner } from "./agentLogo";

const LOOK_AGAIN_MS = 5000;
const FIELD = "h-8 rounded-md border border-input bg-transparent px-2 font-mono text-xs outline-none focus:border-ring";

type Target = Pick<FoundComputer, "address" | "name">;

/** `children` go below the first step only: another way to do the same */
export function LinkWizard({ onDone, children }: { onDone: (device: string) => void; children?: React.ReactNode }) {
  const t = useT();
  const [target, setTarget] = useState<Target | null>(null);
  const [link, setLink] = useState<LinkedComputer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const linked = useLinks((l) => !!link && l.computers.some((c) => c.id === link.id));
  const connected = useLinks((l) => !!link && !!l.connected[link.id]);
  // Refused there: the link is gone on both sides
  useEffect(() => {
    if (!link || linked) return;
    setError(t("remote.pcRefusedThere", { name: link.name }));
    setLink(null);
    setTarget(null);
  }, [link, linked, t]);

  // Seen here: it needs no notification
  const seen = link && (connected || !linked) ? link.id : null;
  useEffect(() => {
    if (seen) linkOutcomeSeen(seen);
  }, [seen]);

  const step = link ? 3 : target ? 2 : 1;
  const name = link?.name ?? target?.name ?? "";
  const title = connected
    ? t("remote.pcDone", { name })
    : step === 1
      ? t("remote.pcChoose")
      : step === 2
        ? t("remote.pcEnterCode")
        : t("remote.pcApproveThere", { name });
  const hint = connected
    ? t("remote.pcDoneHint", { address: computerAddress(name) })
    : step === 1
      ? t("remote.pcChooseHint")
      : step === 2
        ? t("remote.pcEnterCodeHint", { name })
        : t("remote.pcApproveThereHint", { name });
  return (
    <>
      <section aria-label={title} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="flex items-center gap-2 font-medium">
            {connected && <Check className="size-4 shrink-0 text-working" aria-hidden />}
            <span className="min-w-0 truncate">{title}</span>
            {!connected && <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">{step} / 3</span>}
          </h3>
          <p className="text-xs leading-relaxed text-muted-foreground">{hint}</p>
        </div>
        {error && step === 1 && (
          <p role="alert" className="m-0 text-xs text-error">
            {error}
          </p>
        )}
        {link && connected ? (
          <Button size="sm" className="self-start" onClick={() => onDone(link.device)} autoFocus>
            {t("remote.pcFinish")}
          </Button>
        ) : step === 1 ? (
          <Choose
            onChoose={(c) => {
              setError(null);
              setTarget(c);
            }}
          />
        ) : step === 2 ? (
          <Code target={target!} onBack={() => setTarget(null)} onLinked={setLink} />
        ) : (
          <div className="flex items-center justify-between gap-4">
            <p role="status" className="m-0 flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" aria-hidden />
              {t("remote.awaitingApproval")}
            </p>
            <Button variant="outline" size="sm" onClick={() => link && onDone(link.device)}>
              {t("remote.close")}
            </Button>
          </div>
        )}
      </section>
      {step === 1 && children}
    </>
  );
}

function Choose({ onChoose }: { onChoose: (computer: Target) => void }) {
  const t = useT();
  const [found, setFound] = useState<FoundComputer[] | null>(null);
  const [typing, setTyping] = useState(false);
  const [address, setAddress] = useState("");
  // Again and again: Remote may be turned on there at any moment
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let ended = false;
    const look = () =>
      void api
        .linkFound()
        .then(
          (f) => !ended && setFound(f),
          () => !ended && setFound((cur) => cur ?? []),
        )
        .finally(() => {
          if (!ended) timer = setTimeout(look, LOOK_AGAIN_MS);
        });
    look();
    return () => {
      ended = true;
      clearTimeout(timer);
    };
  }, []);
  const type = (e: React.FormEvent) => {
    e.preventDefault();
    const typed = address.trim().replace(/\/+$/, "");
    const host = typed.replace(/^https?:\/\//, "");
    // Named as it will be once linked (name_of in link.rs)
    onChoose({ address: typed, name: /^\d/.test(host) ? host : host.split(/[.:]/)[0] });
  };
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {found === null ? (
        <p role="status" className="m-0 flex h-8 items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" aria-hidden />
          {t("remote.pcSearching")}
        </p>
      ) : found.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">{t("remote.pcNoneFound")}</p>
      ) : (
        <div className="-mx-2 flex max-h-64 flex-col overflow-y-auto">
          {found.map((c) => {
            const ready = c.state === "waiting" || c.state === "ready";
            return (
              <button
                key={c.address}
                type="button"
                disabled={!ready}
                onClick={() => onChoose(c)}
                className={cn("flex h-9 shrink-0 items-center gap-2 rounded-md px-2 text-left", ready ? "hover:bg-accent" : "text-muted-foreground")}
              >
                <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 grow truncate">{c.name}</span>
                {!ready && (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {typeof c.state === "object" ? t("remote.pcNeedsUpdate", { version: c.state.version.theirs }) : t("remote.pcNoAnswer")}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
      {typing ? (
        <form onSubmit={type} className="flex items-end gap-2">
          <label className="flex min-w-0 grow flex-col gap-1 text-xs">
            {t("remote.pcAddress")}
            <input {...PLAIN_TEXT} autoFocus required value={address} onChange={(e) => setAddress(e.target.value)} placeholder="https://" className={FIELD} />
          </label>
          <Button type="submit" variant="outline" size="sm" className="h-8">
            {t("remote.pcNext")}
          </Button>
        </form>
      ) : (
        <Button variant="outline" size="sm" className="self-start" onClick={() => setTyping(true)}>
          {t("remote.pcEnterAddress")}
        </Button>
      )}
    </div>
  );
}

function Code({ target, onBack, onLinked }: { target: Target; onBack: () => void; onLinked: (link: LinkedComputer) => void }) {
  const t = useT();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connect = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const link = await api.linkAdd(target.address, code);
      linkAsked(link);
      await reloadLinks();
      onLinked(link);
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };
  return (
    <form onSubmit={(e) => void connect(e)} className="flex flex-col gap-4">
      <input
        {...PLAIN_TEXT}
        autoFocus
        required
        aria-label={t("remote.pcCode")}
        inputMode="numeric"
        pattern="[0-9]{6}"
        maxLength={6}
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
        className={cn(FIELD, "h-10 w-40 text-base tracking-widest tabular-nums")}
      />
      <p className="m-0 text-xs leading-relaxed text-muted-foreground">{t("remote.pcMutual")}</p>
      {error && (
        <p role="alert" className="m-0 text-xs text-error">
          {error}
        </p>
      )}
      <div className="flex justify-between">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onBack}>
          <ArrowLeft aria-hidden />
          {t("remote.back")}
        </Button>
        <Button type="submit" size="sm" disabled={busy || code.length !== 6}>
          {busy && <Spinner className="size-3.5" aria-hidden />}
          {t("remote.pcConnect")}
        </Button>
      </div>
    </form>
  );
}
