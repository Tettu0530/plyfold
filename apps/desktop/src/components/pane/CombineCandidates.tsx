import { Check, ChevronRight, CircleX, Equal, FileDiff, GitBranch, GitMerge, List, Split, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import type { CandidateComparison, CombineFile, CombineOutcome, CombinePick, CombineRelation, SessionRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore, type SessionView } from "@/state/store";
import { Spinner } from "../icons";
import { CompareAction as Action } from "./CompareAction";
import { runName } from "./ComparisonHistory";

/** What is taken from each file: all of it, or the hunks at these indexes. A file that is not listed is left out */
type Picks = Record<string, "all" | number[]>;

const RELATION_ICON: Record<CombineRelation, typeof Equal> = { same: Equal, base_untouched: FileDiff, both_changed: Split };

/** The picks as the backend takes them, skipping files with no hunk left */
const toApi = (picks: Picks): CombinePick[] =>
  Object.entries(picks)
    .filter(([, v]) => v === "all" || v.length > 0)
    .map(([path, v]) => ({ path, hunks: v === "all" ? null : [...v].sort((a, b) => a - b) }));

export function CombineCandidates({
  members,
  blocked,
  onBusy,
  onCombined,
}: {
  members: SessionView[];
  blocked: boolean;
  onBusy: (busy: boolean) => void;
  /** A candidate was made: its row offers a PR straight away */
  onCombined?: (record: SessionRecord) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [baseChoice, setBase] = useState("");
  const [sourceChoice, setSource] = useState("");
  const [loaded, setLoaded] = useState<{ key: string; comparison: CandidateComparison }>();
  const [picks, setPicks] = useState<Picks>({});
  const [expanded, setExpanded] = useState<string[]>([]);
  // The last preview, for the picks it was made for: a preview of other picks no longer counts
  const [preview, setPreview] = useState<{ key: string; outcomes: Record<string, CombineOutcome> }>();
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<SessionRecord>();
  const previewToken = useRef(0);
  const candidates = members.map((m) => m.record).filter((r) => r.worktree_path && r.base_ref);
  const base = candidates.find((r) => r.id === baseChoice) ?? candidates[0];
  const sources = candidates.filter((r) => r.id !== base?.id && r.repo_path === base?.repo_path && r.base_ref === base?.base_ref);
  const source = sources.find((r) => r.id === sourceChoice) ?? sources[0];
  const key = `${base?.id}:${source?.id}`;
  const comparison = loaded?.key === key ? loaded.comparison : undefined;
  const chosen = toApi(picks);
  const chosenKey = JSON.stringify(chosen);
  const outcomes = preview?.key === chosenKey ? preview.outcomes : undefined;
  const checking = chosen.length > 0 && !outcomes;
  const conflicts = outcomes ? chosen.filter((p) => outcomes[p.path] && !outcomes[p.path].applies) : [];
  const disabled = blocked || applying || loading;

  // Try the picks on the base candidate shortly after they change, so conflicts show before anything is created
  useEffect(() => {
    const token = ++previewToken.current;
    if (!comparison || !base || !source || chosen.length === 0) return;
    const timer = setTimeout(() => {
      api
        .previewCombine(base.id, source.id, comparison.tree, chosen)
        .then((list) => token === previewToken.current && setPreview({ key: chosenKey, outcomes: Object.fromEntries(list.map((o) => [o.path, o])) }))
        .catch((problem) => token === previewToken.current && setError(String(problem)));
    }, 400);
    return () => clearTimeout(timer);
    // chosenKey stands for chosen
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosenKey, comparison, base?.id, source?.id]);

  if (!inTauri || candidates.length < 2) return null;

  const clear = () => {
    setLoaded(undefined);
    setPicks({});
    setExpanded([]);
    setPreview(undefined);
    setError("");
    setResult(undefined);
  };
  const load = async () => {
    if (!base || !source || disabled) return;
    clear();
    setLoading(true);
    try {
      setLoaded({ key, comparison: await api.compareCandidates(base.id, source.id) });
    } catch (problem) {
      setError(String(problem));
    } finally {
      setLoading(false);
    }
  };
  const combine = async () => {
    if (!base || !source || !comparison || disabled || chosen.length === 0 || conflicts.length > 0) return;
    setApplying(true);
    setError("");
    setResult(undefined);
    onBusy(true);
    try {
      const combined = await api.combineComparison(base.id, source.id, comparison.tree, chosen);
      setResult(combined);
      onCombined?.(combined);
      setPicks({});
      setPreview(undefined);
      useStore.getState().bumpDiff();
    } catch (problem) {
      setError(String(problem));
    } finally {
      setApplying(false);
      onBusy(false);
    }
  };
  const setFile = (file: CombineFile, on: boolean) =>
    setPicks((old) => {
      const next = { ...old };
      if (on) next[file.path] = "all";
      else delete next[file.path];
      return next;
    });
  const setHunk = (file: CombineFile, index: number, on: boolean) =>
    setPicks((old) => {
      const all = file.hunks.map((_, i) => i);
      const current = old[file.path] === "all" ? all : ((old[file.path] as number[] | undefined) ?? []);
      const list = on ? [...new Set([...current, index])] : current.filter((i) => i !== index);
      const next = { ...old };
      if (list.length === 0) delete next[file.path];
      else next[file.path] = list.length === all.length ? "all" : list;
      return next;
    });
  const label = (record: SessionRecord) =>
    t("compare.summaryCandidate", { number: members.findIndex((m) => m.record.id === record.id) + 1, profile: runName(record) });
  const relationLabel: Record<CombineRelation, string> = {
    same: t("compare.combineSame"),
    base_untouched: t("compare.combineUntouched"),
    both_changed: t("compare.combineBoth"),
  };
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
  const outcomeMark = (path: string) => {
    if (!picks[path]) return null;
    const outcome = outcomes?.[path];
    if (!outcome) return <Spinner className="size-3.5 text-muted-foreground" aria-label={t("compare.combineChecking")} />;
    if (outcome.applies)
      return (
        <span className="flex items-center gap-1 text-working">
          <Check className="size-3.5" aria-hidden />
          {t("compare.combineApplies")}
        </span>
      );
    return (
      <span className="flex items-center gap-1 text-error" title={outcome.message ?? undefined}>
        {outcome.conflict ? <TriangleAlert className="size-3.5" aria-hidden /> : <CircleX className="size-3.5" aria-hidden />}
        {outcome.conflict ? t("compare.combineConflict") : t("compare.combineFails")}
      </span>
    );
  };
  const counts = comparison
    ? (["same", "base_untouched", "both_changed"] as const).map((r) => [r, comparison.files.filter((f) => f.relation === r).length] as const)
    : [];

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
          {comparison && (
            <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col gap-1 p-0">
              <legend className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>{t("compare.combineFiles")}</span>
                {counts
                  .filter(([, n]) => n > 0)
                  .map(([r, n]) => {
                    const Icon = RELATION_ICON[r];
                    return (
                      <span key={r} className="flex items-center gap-1">
                        <Icon className="size-3.5" aria-hidden />
                        {relationLabel[r]}
                        <span className="font-mono tabular">{n}</span>
                      </span>
                    );
                  })}
              </legend>
              {comparison.files.length ? (
                <div className="max-h-96 overflow-auto rounded-md border py-1">
                  {comparison.files.map((file) => {
                    const pick = picks[file.path];
                    const same = file.relation === "same";
                    const splittable = file.hunks.length > 1;
                    const isOpen = expanded.includes(file.path);
                    const Icon = RELATION_ICON[file.relation];
                    return (
                      <div key={file.path} className={cn("flex min-w-0 flex-col", same && "text-muted-foreground")}>
                        <div className="flex min-w-0 items-center gap-2 px-2 py-1 hover:bg-accent">
                          <input
                            type="checkbox"
                            aria-label={file.path}
                            disabled={same}
                            checked={pick === "all"}
                            ref={(el) => {
                              if (el) el.indeterminate = Array.isArray(pick) && pick.length > 0;
                            }}
                            onChange={(event) => setFile(file, event.target.checked)}
                            className="shrink-0 accent-current"
                          />
                          {splittable ? (
                            <button
                              type="button"
                              aria-expanded={isOpen}
                              aria-label={t("compare.combineShowHunks")}
                              onClick={() => setExpanded((old) => (isOpen ? old.filter((p) => p !== file.path) : [...old, file.path]))}
                              className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-accent"
                            >
                              <ChevronRight className={cn("size-3.5 transition-transform motion-reduce:transition-none", isOpen && "rotate-90")} aria-hidden />
                            </button>
                          ) : (
                            <span className="size-5 shrink-0" />
                          )}
                          <span className="min-w-0 grow font-mono text-xs break-all">{file.path}</span>
                          <span className="flex shrink-0 items-center gap-3 text-xs">
                            {splittable && <span className="text-muted-foreground">{t("compare.combineHunks", { count: file.hunks.length })}</span>}
                            {file.hunks.length === 0 && !same && <span className="text-muted-foreground">{t("compare.combineWhole")}</span>}
                            <span className="flex items-center gap-1 text-muted-foreground" title={relationLabel[file.relation]}>
                              <Icon className="size-3.5" aria-hidden />
                              <span className="sr-only">{relationLabel[file.relation]}</span>
                            </span>
                            {outcomeMark(file.path)}
                          </span>
                        </div>
                        {splittable && isOpen && (
                          <div className="flex flex-col gap-1 py-1 pr-2 pl-9">
                            {file.hunks.map((hunk, index) => {
                              const on = pick === "all" || (Array.isArray(pick) && pick.includes(index));
                              return (
                                <label key={index} className="flex min-w-0 items-start gap-2 rounded-md border p-1.5">
                                  <input
                                    type="checkbox"
                                    checked={on}
                                    onChange={(event) => setHunk(file, index, event.target.checked)}
                                    className="mt-0.5 shrink-0 accent-current"
                                  />
                                  <span className="flex min-w-0 grow flex-col gap-1">
                                    <span className="flex items-center gap-2 font-mono text-xs text-muted-foreground tabular">
                                      <span className="min-w-0 truncate">{hunk.header}</span>
                                      <span className="ml-auto shrink-0 text-working">+{hunk.added}</span>
                                      <span className="shrink-0 text-error">−{hunk.removed}</span>
                                    </span>
                                    <pre className="m-0 max-h-48 overflow-auto font-mono text-xs leading-5">
                                      {hunk.lines.map((line, i) => (
                                        <div
                                          key={i}
                                          className={cn(
                                            "px-1 whitespace-pre",
                                            line.startsWith("+") && "bg-working/10 text-working",
                                            line.startsWith("-") && "bg-error/10 text-error",
                                            line.startsWith("\\") && "text-muted-foreground",
                                          )}
                                        >
                                          {line || " "}
                                        </div>
                                      ))}
                                    </pre>
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <span className="text-xs text-muted-foreground">{t("compare.combineNoFiles")}</span>
              )}
            </fieldset>
          )}
          {chosen.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Action
                primary
                icon={applying ? <Spinner className="size-3.5" /> : <GitMerge className="size-3.5" aria-hidden />}
                disabled={disabled || checking || conflicts.length > 0}
                onClick={() => void combine()}
              >
                {t("compare.combineCreate")}
              </Action>
              <span className="text-xs text-muted-foreground">
                {conflicts.length > 0 ? t("compare.combineClearConflicts") : t("compare.files", { count: chosen.length })}
              </span>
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
