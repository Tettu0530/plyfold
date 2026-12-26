import { Share } from "lucide-react";
import { useState } from "react";

import { useT } from "@/i18n";
import { write } from "./send";

/** Added to the Home Screen (which keeps its own cookies, so pairing belongs there), or not on an iPhone at all */
const standalone = () => window.matchMedia("(display-mode: standalone)").matches || !/iPhone|iPad/.test(navigator.userAgent);

/** The box for the code a computer shows. `computer`: null while none is chosen */
export function CodeForm({ computer, onPaired }: { computer: string | null; onPaired: () => void }) {
  const t = useT();
  const [code, setCode] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "refused" | "failed">("idle");
  const send = async () => {
    if (computer === null) return;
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
        void send();
      }}
    >
      {/* 16px text: iOS zooms into smaller inputs */}
      <input
        aria-label={t("remote.code")}
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
        inputMode="numeric"
        autoComplete="one-time-code"
        className="h-12 rounded-md border border-input bg-transparent px-4 font-mono text-base tracking-widest"
      />
      {(state === "refused" || state === "failed") && (
        <p role="alert" className="text-xs leading-relaxed text-error">
          {t(state === "refused" ? "remote.codeRefused" : computer ? "remote.addFailed" : "remote.pairFailed")}
        </p>
      )}
      <button
        type="submit"
        disabled={computer === null || code.length !== 6 || state === "sending"}
        className="h-12 rounded-md bg-primary font-medium text-primary-foreground disabled:opacity-50"
      >
        {t("remote.pair")}
      </button>
    </form>
  );
}

export function Pair({ onPaired }: { onPaired: () => void }) {
  const t = useT();
  return (
    <div className="remote-screen flex flex-col gap-6 overflow-y-auto bg-background px-6 pb-[env(safe-area-inset-bottom)] text-sm text-foreground">
      <h1 className="pt-8 text-base font-medium">{t("remote.pairTitle")}</h1>
      {!standalone() ? (
        <p className="flex gap-3 leading-relaxed">
          <Share className="mt-0.5 size-4 shrink-0" aria-hidden />
          {t("remote.addToHome")}
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          <p className="leading-relaxed text-muted-foreground">{t("remote.pairHint")}</p>
          <CodeForm computer="" onPaired={onPaired} />
        </div>
      )}
    </div>
  );
}
