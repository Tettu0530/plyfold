import { Monitor } from "lucide-react";
import { useEffect, useState } from "react";

import { Spinner } from "@/components/agentLogo";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { addComputer, computerName, hostOf, useComputers } from "./computers";
import { goBack } from "./nav";
import { CodeForm } from "./Pair";
import { read } from "./send";
import { Row, Rows, Scroll, TopBar } from "./ui";

interface Found {
  host: string;
  name: string;
}

/** Pair with one more of the person's computers: which one, then its code. `again`: one already on the list that no longer
 * knows this phone. `from`: a connected computer, which knows what else is on in the person's network */
export function AddComputer({ again, from, onPaired }: { again: string | null; from: string | null; onPaired: (computer: string) => void }) {
  const t = useT();
  const paired = useComputers();
  const known = paired.find((c) => c.id === again);
  const [chosen, setChosen] = useState<Found | null>(again === null ? null : { host: again, name: known ? computerName(known) : again });
  const [found, setFound] = useState<Found[] | null>(from === null ? [] : null);
  const [address, setAddress] = useState("");
  useEffect(() => {
    if (again !== null || from === null) return;
    let gone = false;
    read(from, "/api/computers")
      .then(async (r) => (r.ok ? ((await r.json()) as Found[]) : []))
      // The address can still be typed
      .catch(() => [])
      .then((all) => !gone && setFound(all));
    return () => {
      gone = true;
    };
  }, [again, from]);
  const offered = found?.filter((c) => hostOf(c.host) && !paired.some((p) => p.id === c.host));
  const typed = hostOf(address);
  if (chosen)
    return (
      <>
        <TopBar title={again === null ? t("remote.addComputer") : t("remote.pair")} parent={{ page: "home" }} />
        <Scroll className="flex flex-col gap-6 px-4 pt-5 pb-[calc(var(--home)+1rem)]">
          <Rows>
            <Row
              icon={<Monitor className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />}
              label={chosen.name}
              detail={chosen.host !== chosen.name && chosen.host}
            >
              {again === null && (
                <button type="button" onClick={() => setChosen(null)} className="-mr-2 h-10 shrink-0 rounded-md px-2 font-medium active:bg-accent">
                  {t("remote.change")}
                </button>
              )}
            </Row>
          </Rows>
          <p className="leading-relaxed text-muted-foreground">{t("remote.addCodeHint", { name: chosen.name })}</p>
          <CodeForm
            computer={chosen.host}
            onPaired={() => {
              addComputer(chosen.host);
              onPaired(chosen.host);
              goBack({ page: "home" });
            }}
          />
        </Scroll>
      </>
    );
  return (
    <>
      <TopBar title={t("remote.addComputer")} parent={{ page: "home" }} />
      <Scroll className="flex flex-col gap-7 px-4 pt-5 pb-[calc(var(--home)+1rem)]">
        <Rows title={t("remote.foundComputers")} note={t("remote.addComputerHint")}>
          {!offered ? (
            <Row icon={<Spinner className="size-4 shrink-0 text-muted-foreground" aria-hidden />} label={t("remote.pcSearching")} />
          ) : offered.length === 0 ? (
            <p className="px-3.5 py-3 leading-relaxed text-muted-foreground">{t("remote.pcNoneFound")}</p>
          ) : (
            offered.map((c) => (
              <Row
                key={c.host}
                icon={<Monitor className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />}
                label={c.name}
                leads
                onClick={() => setChosen(c)}
              />
            ))
          )}
        </Rows>
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed) setChosen({ host: typed, name: typed });
          }}
        >
          <label htmlFor="remote-address" className="px-1 text-xs text-muted-foreground">
            {t("remote.pcEnterAddress")}
          </label>
          <div className="flex gap-2">
            <input
              id="remote-address"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              type="url"
              enterKeyHint="next"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="h-12 min-w-0 grow rounded-lg border border-input bg-card px-3.5 font-mono text-foreground outline-none focus:border-ring"
            />
            <Button type="submit" variant="outline" disabled={!typed} className="h-12 px-4 text-sm">
              {t("remote.pcNext")}
            </Button>
          </div>
        </form>
      </Scroll>
    </>
  );
}
