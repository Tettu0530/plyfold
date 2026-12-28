// The branch a new session's worktree starts from: local and remote branches, the default (the remote's default
// branch, else the one checked out in the folder) picked until another one is
import { Check, GitBranch, Search } from "lucide-react";
import { useState } from "react";

import { useT } from "@/i18n";
import { PLAIN_TEXT } from "@/lib/fields";
import { chosenBase, filterBranches } from "@/lib/startBranchParts";
import type { StartBranches } from "@/lib/types";
import { cn } from "@/lib/utils";
import { PopoverList } from "@/components/ui/popover";

export function StartBranchPicker({
  id,
  branches,
  value,
  onPick,
}: {
  id: string;
  branches: StartBranches | null;
  /** The branch picked; null: the default */
  value: string | null | undefined;
  /** null when the default is picked */
  onPick: (branch: string | null) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const chosen = chosenBase(branches, value);
  const shown = branches ? filterBranches(branches, query) : null;
  const groups = shown
    ? ([
        ["local", t("draft.startBranchLocal"), shown.local],
        ["remote", t("draft.startBranchRemote"), shown.remote],
      ] as const)
    : [];
  return (
    <div className="flex min-h-0 flex-col gap-1.5 border-t border-border px-1 pt-2 pb-1">
      <span id={`${id}-start-branch`} className="shrink-0 px-1 text-xs text-muted-foreground">
        {t("draft.startBranch")}
      </span>
      {!shown ? (
        <p className="px-1 text-xs text-muted-foreground">{t("draft.startBranchLoading")}</p>
      ) : (
        <>
          <label className="flex h-7 shrink-0 items-center gap-2 rounded-md border px-2 focus-within:outline focus-within:outline-ring">
            <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <input
              value={query}
              {...PLAIN_TEXT}
              aria-label={t("draft.startBranchSearch")}
              placeholder={t("draft.startBranchSearch")}
              onChange={(e) => setQuery(e.target.value)}
              className="min-w-0 grow bg-transparent text-xs outline-none placeholder:text-muted-foreground"
            />
          </label>
          <PopoverList role="radiogroup" aria-labelledby={`${id}-start-branch`} className="flex max-h-48 flex-col gap-0.5">
            {groups.map(
              ([key, label, names]) =>
                names.length > 0 && (
                  <div key={key} className="flex flex-col gap-0.5">
                    <span className="px-1 pt-1 text-xs text-muted-foreground">{label}</span>
                    {names.map((name) => {
                      const on = name === chosen;
                      return (
                        <button
                          key={name}
                          type="button"
                          role="radio"
                          aria-checked={on}
                          onClick={() => onPick(name === branches?.default ? null : name)}
                          className={cn(
                            "flex h-7 shrink-0 items-center gap-2 rounded-md px-2 text-left text-xs transition-colors hover:bg-accent",
                            on && "bg-accent",
                          )}
                        >
                          <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                          <span className="min-w-0 grow truncate font-mono" title={name}>
                            {name}
                          </span>
                          {name === branches?.default && <span className="shrink-0 text-muted-foreground">{t("draft.startBranchDefault")}</span>}
                          {on && <Check className="size-3.5 shrink-0" aria-hidden />}
                        </button>
                      );
                    })}
                  </div>
                ),
            )}
            {shown.local.length + shown.remote.length === 0 && <p className="px-1 py-1 text-xs text-muted-foreground">{t("draft.startBranchNone")}</p>}
          </PopoverList>
        </>
      )}
    </div>
  );
}
