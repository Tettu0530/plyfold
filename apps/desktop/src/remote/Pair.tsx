import { useRef, useState } from "react";

import { Spinner } from "@/components/agentLogo";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { write } from "./send";

/** Added to the Home Screen (which keeps its own cookies, so pairing belongs there), or not on an iPhone at all */
const standalone = () => window.matchMedia("(display-mode: standalone)").matches || !/iPhone|iPad/.test(navigator.userAgent);

const DIGITS = 6;

/** The code a computer shows. It is sent once whole */
export function CodeForm({ computer, onPaired }: { computer: string; onPaired: () => void }) {
  const t = useT();
  const [code, setCode] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "refused" | "failed">("idle");
  const [focused, setFocused] = useState(false);
  const box = useRef<HTMLInputElement>(null);
  const send = async (code: string) => {
    setState("sending");
    try {
      const r = await write(computer, "/api/pair", { code });
      if (r.ok) {
        onPaired();
        return;
      }
      setCode("");
      setState(r.status === 403 ? "refused" : "failed");
    } catch {
      setState("failed");
    }
  };
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void send(code);
      }}
    >
      {/* The boxes are only drawn. The field over them, which cannot be seen, is what is typed and pasted into */}
      <div className="relative">
        <div className="flex gap-2" aria-hidden>
          {Array.from({ length: DIGITS }, (_, i) => (
            <span
              key={i}
              className={cn(
                "grid h-14 min-w-0 grow basis-0 place-items-center rounded-lg border border-input bg-card font-mono text-lg tabular",
                focused && i === Math.min(code.length, DIGITS - 1) && "border-ring ring-1 ring-ring",
              )}
            >
              {code[i]}
            </span>
          ))}
        </div>
        <input
          ref={box}
          autoFocus
          aria-label={t("remote.code")}
          value={code}
          readOnly={state === "sending"}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(e) => {
            const next = e.target.value.replace(/\D/g, "").slice(0, DIGITS);
            setCode(next);
            if (next.length === DIGITS && next !== code) void send(next);
            else setState("idle");
          }}
          inputMode="numeric"
          autoComplete="one-time-code"
          className="absolute inset-0 size-full opacity-0"
        />
      </div>
      {(state === "refused" || state === "failed") && (
        <p role="alert" className="leading-relaxed text-error">
          {t(state === "refused" ? "remote.codeRefused" : computer ? "remote.addFailed" : "remote.pairFailed")}
        </p>
      )}
      <Button type="submit" disabled={code.length !== DIGITS || state === "sending"} className="h-12 text-sm">
        {state === "sending" && <Spinner className="size-4" aria-hidden />}
        {t("remote.pair")}
      </Button>
    </form>
  );
}

/** What to do, in order */
export function Steps({ steps }: { steps: string[] }) {
  return (
    <ol className="flex flex-col gap-4">
      {steps.map((step, i) => (
        <li key={i} className="flex gap-3 leading-relaxed">
          <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted font-mono text-xs tabular" aria-hidden>
            {i + 1}
          </span>
          {step}
        </li>
      ))}
    </ol>
  );
}

function Page({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="remote-screen flex flex-col overflow-y-auto bg-background text-sm text-foreground">
      <div className="mx-auto flex w-full max-w-md flex-col gap-6 px-6 pt-10 pb-[calc(var(--home)+1.5rem)]">
        <img src="/remote/icon.png" alt="" className="size-14 rounded-xl border" />
        <h1 className="text-lg font-semibold">{title}</h1>
        {children}
      </div>
    </main>
  );
}

export function Pair({ onPaired }: { onPaired: () => void }) {
  const t = useT();
  if (!standalone())
    return (
      <Page title={t("remote.installTitle")}>
        <p className="leading-relaxed text-muted-foreground">{t("remote.installWhy")}</p>
        <Steps steps={[t("remote.installShare"), t("remote.installAdd"), t("remote.installOpen")]} />
      </Page>
    );
  return (
    <Page title={t("remote.pairTitle")}>
      <Steps steps={[t("remote.openOnComputer"), t("remote.pairCode")]} />
      <CodeForm computer="" onPaired={onPaired} />
    </Page>
  );
}

/** Paired, but nobody has let the phone in yet. The page goes on by itself once someone does */
export function AwaitingApproval() {
  const t = useT();
  return (
    <Page title={t("remote.unapproved")}>
      <Steps steps={[t("remote.openOnComputer"), t("remote.approveHere")]} />
      <p role="status" className="flex items-center gap-2.5 text-muted-foreground">
        <Spinner className="size-4" aria-hidden />
        {t("remote.awaitingApproval")}
      </p>
    </Page>
  );
}
