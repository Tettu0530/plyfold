import { Monitor } from "lucide-react";
import { useEffect, useState } from "react";

import { useT } from "@/i18n";
import { addComputer, hostOf, useComputers } from "./computers";
import { goBack } from "./nav";
import { CodeForm } from "./Pair";
import { read } from "./send";
import { Heading, Scroll, SheetRow, TopBar } from "./ui";

/** Pair with one more of the person's computers. `again`: one already on the list that no longer knows this phone.
 * `from`: a connected computer, which knows what else is on in the person's network */
export function AddComputer({ again, from, onPaired }: { again: string | null; from: string | null; onPaired: (computer: string) => void }) {
  const t = useT();
  const paired = useComputers();
  const [found, setFound] = useState<{ host: string; name: string }[]>([]);
  const [address, setAddress] = useState("");
  useEffect(() => {
    if (again !== null || from === null) return;
    let gone = false;
    read(from, "/api/computers")
      .then(async (r) => r.ok && !gone && setFound((await r.json()) as { host: string; name: string }[]))
      // The address can still be typed
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [again, from]);
  const offered = found.filter((c) => hostOf(c.host) && !paired.some((p) => p.id === c.host));
  const computer = again ?? hostOf(address);
  return (
    <>
      <TopBar title={t("remote.addComputer")} parent={{ page: "home" }} />
      <Scroll className="flex flex-col gap-4 px-4 pt-3 pb-[calc(env(safe-area-inset-bottom)+1rem)]">
        <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.addComputerHint")}</p>
        {again === null && (
          <>
            {offered.length > 0 && (
              <section className="-mx-2">
                <Heading>{t("remote.foundComputers")}</Heading>
                {offered.map((c) => (
                  <SheetRow
                    key={c.host}
                    icon={<Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
                    label={c.name}
                    detail={c.host}
                    on={computer === c.host}
                    onClick={() => setAddress(c.host)}
                  />
                ))}
              </section>
            )}
            <label className="flex flex-col gap-1.5 text-xs text-muted-foreground">
              {t("remote.address")}
              <input
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                type="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="h-12 min-w-0 rounded-md border border-input bg-transparent px-4 font-mono text-base text-foreground"
              />
            </label>
          </>
        )}
        {again && <p className="truncate font-mono text-xs">{again}</p>}
        <span className="-mb-2.5 text-xs text-muted-foreground" aria-hidden>
          {t("remote.code")}
        </span>
        <CodeForm
          computer={computer}
          onPaired={() => {
            addComputer(computer!);
            onPaired(computer!);
            goBack({ page: "home" });
          }}
        />
      </Scroll>
    </>
  );
}
