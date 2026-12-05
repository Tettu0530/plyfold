import { GitBranch, GitMerge, List } from "lucide-react";
import { useState } from "react";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import type { SessionRecord } from "@/lib/types";
import { useStore, type SessionView } from "@/state/store";
import { Spinner } from "../icons";
import { CompareAction as Action } from "./CompareAction";
import { runName } from "./ComparisonHistory";

type Selection = Awaited<ReturnType<typeof api.comparisonSelection>>;

export function CombineCandidates({ members, blocked, onBusy }: { members: SessionView[]; blocked: boolean; onBusy: (busy: boolean) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [baseChoice, setBase] = useState("");
  const [sourceChoice, setSource] = useState("");
  const [preview, setPreview] = useState<{ source: string; selection: Selection }>();
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<SessionRecord>();
  const candidates = members.map((m) => m.record).filter((r) => r.worktree_path && r.base_ref);
  const base = candidates.find((r) => r.id === baseChoice) ?? candidates[0];
  const sources = candidates.filter((r) => r.id !== base?.id && r.repo_path === base?.repo_path && r.base_ref === base?.base_ref);
  const source = sources.find((r) => r.id === sourceChoice) ?? sources[0];
  const selection = preview && preview.source === source?.id ? preview.selection : undefined;
  const disabled = blocked || applying || loading;
  if (!inTauri || candidates.length < 2) return null;

  const clear = () => {
    setPreview(undefined);
    setSelected([]);
    setError("");
    setResult(undefined);
  };
  const load = async () => {
    if (!source || disabled) return;
    clear();
    setLoading(true);
    try {
      const selection = await api.comparisonSelection(source.id);
      setPreview({ source: source.id, selection });
    } catch (problem) {
      setError(String(problem));
    } finally {
      setLoading(false);
    }
  };
  const combine = async () => {
    if (!base || !source || !selection || disabled || selected.length === 0) return;
    setApplying(true);
    setError("");
    setResult(undefined);
    onBusy(true);
    try {
      const combined = await api.combineComparison(base.id, source.id, selection.tree, selected);
      setResult(combined);
      setSelected([]);
      useStore.getState().bumpDiff();
    } catch (problem) {
      setError(String(problem));
    } finally {
      setApplying(false);
      onBusy(false);
    }
  };
  const label = (record: SessionRecord) =>
    t("compare.summaryCandidate", { number: members.findIndex((m) => m.record.id === record.id) + 1, profile: runName(record) });
  const picker = (name: string, value: string | undefined, choices: SessionRecord[], onChange: (id: string) => void) => (
    <label className="flex min-w-0 flex-col gap-1 text-xs">
      {name}
      <Select
        value={value}
        disabled={disabled || !choices.length}
        onValueChange={(id) => {
          onChange(id);
          clear();
        }}
      >
        <SelectTrigger size="sm" aria-label={name} className="min-w-0 w-full text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper" align="start">
          {choices.map((choice) => (
            <SelectItem key={choice.id} value={choice.id}>
              {label(choice)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );

  return (
    <details className="nested-surface-3 border" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer rounded-md text-xs font-medium">{t("compare.combineTitle")}</summary>
      {open && (
        <div className="mt-2 flex flex-col gap-2">
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2">
            {picker(t("compare.combineBase"), base?.id, candidates, setBase)}
            {picker(t("compare.combineSource"), source?.id, sources, setSource)}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Action
              icon={loading ? <Spinner className="size-3.5" /> : <List className="size-3.5" aria-hidden />}
              disabled={disabled || !source}
              onClick={() => void load()}
            >
              {t("compare.combineLoad")}
            </Action>
            {!source && <span className="text-xs text-muted-foreground">{t("compare.combineSharedBase")}</span>}
          </div>
          {selection && (
            <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col gap-1 p-0">
              <legend className="mb-1 text-xs text-muted-foreground">{t("compare.combineFiles")}</legend>
              {selection.files.length ? (
                <div className="max-h-56 overflow-auto rounded-md border py-1">
                  {selection.files.map((path) => (
                    <label key={path} className="flex min-w-0 items-center gap-2 px-2 py-1 hover:bg-accent">
                      <input
                        type="checkbox"
                        checked={selected.includes(path)}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setSelected((old) => (checked ? [...old, path] : old.filter((item) => item !== path)));
                        }}
                        className="shrink-0 accent-current"
                      />
                      <span className="min-w-0 font-mono text-xs break-all">{path}</span>
                    </label>
                  ))}
                </div>
              ) : (
                <span className="text-xs text-muted-foreground">{t("compare.combineNoFiles")}</span>
              )}
            </fieldset>
          )}
          {selected.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Action
                primary
                icon={applying ? <Spinner className="size-3.5" /> : <GitMerge className="size-3.5" aria-hidden />}
                disabled={disabled}
                onClick={() => void combine()}
              >
                {t("compare.combineCreate")}
              </Action>
              <span className="text-xs text-muted-foreground">{t("compare.files", { count: selected.length })}</span>
            </div>
          )}
          {error && (
            <p role="alert" className="m-0 text-xs whitespace-pre-wrap text-error">
              {error}
            </p>
          )}
          {result && (
            <div role="status" className="flex flex-wrap items-center gap-2">
              <span className="text-xs">{t("compare.combineReady")}</span>
              <Action icon={<GitBranch className="size-3.5" aria-hidden />} onClick={() => useStore.getState().openDiff(result.id, "session")}>
                {t("compare.diff")}
              </Action>
            </div>
          )}
        </div>
      )}
    </details>
  );
}
