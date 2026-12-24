import { Share } from "lucide-react";
import { useState } from "react";

import { useT } from "@/i18n";

/** Added to the Home Screen (which keeps its own cookies, so pairing belongs there), or not on an iPhone at all */
const standalone = () => window.matchMedia("(display-mode: standalone)").matches || !/iPhone|iPad/.test(navigator.userAgent);

export function Pair({ onPaired }: { onPaired: () => void }) {
  const t = useT();
  const [code, setCode] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "refused" | "failed">("idle");
  const send = async () => {
    setState("sending");
    try {
      const r = await fetch("/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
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
    <div className="remote-screen flex flex-col gap-6 overflow-y-auto bg-background px-6 pt-[calc(env(safe-area-inset-top)+3rem)] pb-[env(safe-area-inset-bottom)] text-sm text-foreground">
      <h1 className="text-base font-medium">{t("remote.pairTitle")}</h1>
      {!standalone() ? (
        <p className="flex gap-3 leading-relaxed">
          <Share className="mt-0.5 size-4 shrink-0" aria-hidden />
          {t("remote.addToHome")}
        </p>
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <label htmlFor="code" className="leading-relaxed text-muted-foreground">
            {t("remote.pairHint")}
          </label>
          {/* 16px text: iOS zooms into smaller inputs */}
          <input
            id="code"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            inputMode="numeric"
            autoComplete="one-time-code"
            className="h-12 rounded-md border border-input bg-transparent px-4 font-mono text-base tracking-widest"
          />
          {(state === "refused" || state === "failed") && (
            <p role="alert" className="text-xs text-error">
              {t(state === "refused" ? "remote.codeRefused" : "remote.pairFailed")}
            </p>
          )}
          <button
            type="submit"
            disabled={code.length !== 6 || state === "sending"}
            className="h-12 rounded-md bg-primary font-medium text-primary-foreground disabled:opacity-50"
          >
            {t("remote.pair")}
          </button>
        </form>
      )}
    </div>
  );
}
