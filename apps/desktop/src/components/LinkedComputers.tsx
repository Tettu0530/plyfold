// Settings → Connections: other computers whose Plyfold opens in a window of its own
import { AppWindow, Link2, Monitor } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { LinkedComputer } from "@/lib/types";

export function LinkedComputers() {
  const t = useT();
  const [links, setLinks] = useState<LinkedComputer[]>([]);
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  // The computer being opened, or "add"
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState(false);
  const load = () => api.linkList().then(setLinks);
  useEffect(() => void load().catch(() => {}), []);
  const run = async (what: string, work: () => Promise<unknown>) => {
    setBusy(what);
    setError(null);
    try {
      await work();
      await load();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.computersHint")}</p>
      {links.map((l) => (
        <div key={l.id} className="flex items-center gap-4">
          <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 grow truncate" title={l.address}>
            {l.name}
          </span>
          <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void run(l.id, () => api.linkOpen(l.id))}>
            <AppWindow aria-hidden />
            {t(busy === l.id ? "remote.connecting" : "remote.openWindow")}
          </Button>
          <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void run(l.id, () => api.linkRemove(l.id))}>
            {t("remote.remove")}
          </Button>
        </div>
      ))}
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setAdded(false);
          void run("add", async () => {
            await api.linkAdd(address, code);
            setAddress("");
            setCode("");
            setAdded(true);
          });
        }}
      >
        <Input
          aria-label={t("remote.address")}
          placeholder="https://name.tailnet.ts.net"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          spellCheck={false}
          autoCapitalize="off"
          className="min-w-0 grow font-mono text-xs"
        />
        <Input
          aria-label={t("remote.code")}
          placeholder={t("remote.code")}
          inputMode="numeric"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
          className="w-28 shrink-0 font-mono text-xs tabular"
        />
        <Button type="submit" variant="outline" size="sm" disabled={busy !== null || !address.trim() || code.length !== 6}>
          <Link2 aria-hidden />
          {t(busy === "add" ? "remote.connecting" : "remote.pair")}
        </Button>
      </form>
      {added && (
        <p role="status" className="text-xs leading-relaxed">
          {t("remote.approveThere")}
        </p>
      )}
      {error && <p className="text-xs text-error">{error}</p>}
    </>
  );
}
