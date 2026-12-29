// The sessions started together from one prompt, side by side in numbers: how each did (state, time, tokens, cost,
// diff), and a way to take the one you want into the repository and put the rest in the trash
import { useProfilesOf } from "@/state/store/links";
import { useHeldSelector, useVisible } from "@/lib/visibility";
import { Check, ExternalLink, GitBranch, GitMerge, GitPullRequest, Scale, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { money, seconds, tokens } from "@/lib/format";
import type { CandidateEvidence, VerifyResult, ComparisonRecord, PullRequest, SessionRecord } from "@/lib/types";
import { comparisonPrDraft } from "@/lib/comparePr";
import { cn } from "@/lib/utils";
import { verdictChoice } from "@/lib/verdict";
import { COMPARISON_HISTORY_PANE, compareGroupOf, isAsking, listedRecords, loadSession, useStore, type SessionView, type State } from "@/state/store";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ProfileOption, ProviderLogo, Spinner, STATUS, StatusIcon, statusLabelKey } from "../icons";
import { settled } from "@/lib/checks";
import { CheckResults, ChecksBar, currentResults, useCompareChecks } from "./CompareChecks";
import { ComparisonHistory, runName } from "./ComparisonHistory";
import { CompareAction as Action } from "./CompareAction";
import { CompareSummary } from "./CompareSummary";
import { CombineCandidates } from "./CombineCandidates";
import { CompareReview } from "./CompareReview";
import { PrFailed } from "./GitMenu";
import { CandidatePrForm, CandidatePrState, useCandidatePr } from "./ComparePr";
import { Textarea } from "@/components/ui/textarea";

const BUSY = new Set(["starting", "working", "awaiting_permission", "stalled"]);

/** What a session's turns add up to (from the transcript in memory) */
export function totals(v: SessionView): { ms: number; input: number; output: number; hasUsage: boolean } {
  let ms = 0;
  let input = 0;
  let output = 0;
  let hasUsage = false;
  for (const it of v.transcript.items) {
    if (it.kind !== "stats" || !it.stats) continue;
    ms += it.stats.elapsed_ms;
    const u = it.stats.usage;
    if (u) {
      hasUsage = true;
      input += u.input + u.cached_read + u.cached_write;
      output += u.output;
    }
  }
  return { ms, input, output, hasUsage };
}

type DiffSum = { files: number; added: number; removed: number };

/** The worktree's changes, read again when the state changes and every few seconds while it works */
function useDiff(id: string, status: string, active: boolean): DiffSum | null {
  const [sum, setSum] = useState<DiffSum | null>(null);
  const version = useStore((s) => s.diffVersion);
  // Polling refreshes what is on screen: none while the tab is behind another or the window is hidden
  const visible = useVisible();
  useEffect(() => {
    if (!inTauri || !active) return;
    let alive = true;
    let pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const stats = await api.sessionDiffStats(id, false, `${version}:${status}`);
        if (alive) setSum(stats);
      } catch {
        if (alive) setSum(null);
      } finally {
        pending = false;
      }
    };
    void load();
    const timer = visible && BUSY.has(status) ? setInterval(load, 5000) : undefined;
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
    };
  }, [visible, id, status, version, active]);
  return sum;
}

/**
 * The branch a candidate would merge into: the one checked out in the original repository, which all the candidates
 * share. Null until known, or when that checkout is not on a branch
 */
function useMergeTarget(id: string | undefined, active: boolean): string | null {
  const version = useStore((s) => s.diffVersion);
  const [target, setTarget] = useState<{ id: string; name: string | null } | null>(null);
  useEffect(() => {
    if (!id || !active) return;
    let alive = true;
    void api.worktreeStatus(id).then(
      (st) => alive && setTarget({ id, name: st.target ?? null }),
      () => alive && setTarget({ id, name: null }),
    );
    return () => {
      alive = false;
    };
  }, [id, active, version]);
  return target && target.id === id ? target.name : null;
}

export function ComparePane({ index, id, active }: { index: number; id: string; active: boolean }) {
  const t = useT();
  const group = compareGroupOf(id);
  const historyOnly = id === COMPARISON_HISTORY_PANE;
  const focused = useStore((s) => s.focusedPane === index);
  const { focusPane } = useStore.getState();
  const listed = useStore((s) => listedRecords(s.records));
  const memberIds = useMemo(
    () =>
      listed
        .filter((record) => record.run_group === group)
        .sort((a, b) => a.created_at - b.created_at)
        .map((record) => record.id),
    [group, listed],
  );
  // Held while the tab is hidden, so a comparison behind another tab skips every candidate's stream updates
  const members = useStore(useShallow(useHeldSelector((s: State) => memberIds.flatMap((id) => (s.sessions[id] ? [s.sessions[id]] : [])))));
  // The verdict on this comparison, if one was asked for: which run it names to take
  const verdictId = useStore((s) => s.verdicts[group]);
  const numbered = useStore((s) => (verdictId ? s.verdictRuns[verdictId] : undefined));
  const verdictView = useStore(useHeldSelector((s: State) => (verdictId ? s.sessions[verdictId] : undefined)));
  const answer = useMemo(() => (verdictView?.transcript.items ?? []).flatMap((it) => (it.kind === "agent" ? [it.text] : [])).join("\n"), [verdictView]);
  // Not answered yet; a conversation that is not loaded (after a restart) is opened from the button instead
  const verdictPending = !!verdictView && (verdictView.transcript.inTurn || (answer === "" && verdictView.historyLoaded));
  const choice = useMemo(
    () =>
      answer
        ? verdictChoice(
            answer,
            members.map((m) => m.record),
            numbered,
          )
        : null,
    [answer, members, numbered],
  );
  const checks = useCompareChecks(group, members[0]?.record.repo_path ?? null, members, active);
  const mergeTarget = useMergeTarget(members[0]?.record.id, active);
  // After one is merged: which, and where it went
  const [merged, setMerged] = useState<{ id: string; target: string } | null>(null);
  const [merging, setMerging] = useState(false);
  const [combining, setCombining] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [recordError, setRecordError] = useState<{ record: ComparisonRecord; message: string } | null>(null);
  const [retrying, setRetrying] = useState(false);
  // Candidates made by combining others in this view: choosing them happened when they were made
  const [combined, setCombined] = useState<ReadonlySet<string>>(new Set());

  // Capture diff metrics before committing or cleaning up the selected worktree.
  const snapshot = async (taken: string, reason: string): Promise<ComparisonRecord> => {
    await Promise.all(members.filter((m) => !m.historyLoaded).map((m) => loadSession(m.record.id).catch(() => {})));
    const savedViews = useStore.getState().sessions;
    const runs = await Promise.all(
      members.map(async (member) => {
        const m = savedViews[member.record.id] ?? member;
        const sum = totals(m);
        const [diff, evidence] = await Promise.all([
          api.sessionDiffStats(m.record.id, false, `${useStore.getState().diffVersion}:${m.record.status}`).catch(() => null),
          api.candidateEvidence(m.record.id).catch(() => undefined),
        ]);
        const results = currentResults(evidence);
        return {
          session_id: m.record.id,
          profile: m.record.profile,
          agent: m.record.agent,
          branch: m.record.branch ?? "",
          elapsed_ms: Math.round(sum.ms),
          input_tokens: sum.input,
          output_tokens: sum.output,
          tokens_available: sum.hasUsage,
          cost_amount: m.info?.cost?.amount ?? null,
          cost_currency: m.info?.cost?.currency ?? null,
          files: diff?.files ?? 0,
          added: diff?.added ?? 0,
          removed: diff?.removed ?? 0,
          diff_available: diff !== null,
          checks: results,
          verification_revision: results.length ? evidence?.checks?.revision : undefined,
        };
      }),
    );
    const first = (savedViews[members[0].record.id] ?? members[0]).transcript.items.find((it) => it.kind === "user");
    return {
      run_group: group,
      repo_path: members[0].record.repo_path,
      title: members[0].record.title,
      instruction: first?.kind === "user" ? first.text : "",
      recorded_at: 0,
      taken_session: taken,
      taken_reason: reason.trim() || null,
      verdict_session: verdictId ?? null,
      verdict_run: choice,
      runs,
    };
  };
  const merge = async (id: string, reason: string) => {
    setMerging(true);
    setMergeError(null);
    try {
      const record = await snapshot(id, reason);
      const wt = await api.worktreeStatus(id);
      if (wt.dirty) {
        const candidate = members.find((member) => member.record.id === id);
        await api.commitSession(id, candidate?.record.title ?? record.title);
      }
      const taken = record.runs.find((run) => run.session_id === id);
      if (taken?.verification_revision && (await api.comparisonRevision(id).catch(() => null)) !== taken.verification_revision) {
        taken.checks = [];
        delete taken.verification_revision;
      }
      const done = await api.mergeSession(id, record);
      const { bumpDiff, refreshComparisonHistory } = useStore.getState();
      bumpDiff();
      setMerged({ id, target: done.target });
      setMergeError(done.cleanup_error ?? null);
      if (done.history_error) setRecordError({ record, message: done.history_error });
      else refreshComparisonHistory();
      return true;
    } catch (error) {
      setMergeError(String(error));
      return false;
    } finally {
      setMerging(false);
    }
  };
  const retryRecord = async () => {
    if (!recordError || retrying) return;
    setRetrying(true);
    try {
      await api.recordComparison(recordError.record);
      setRecordError(null);
      useStore.getState().refreshComparisonHistory();
    } catch (error) {
      setRecordError({ ...recordError, message: String(error) });
    } finally {
      setRetrying(false);
    }
  };
  // The PR title and body for a candidate: the prompt, which candidate was taken and why, its checks and diff size
  const prDraft = async (id: string, reason: string, checks: VerifyResult[], diff: DiffSum | null) => {
    const head = members[0];
    if (head && !head.historyLoaded) await loadSession(head.record.id).catch(() => {});
    const first = head ? (useStore.getState().sessions[head.record.id] ?? head).transcript.items.find((it) => it.kind === "user") : undefined;
    const names = members.map((m, i) => t("compare.summaryCandidate", { number: i + 1, profile: runName(m.record) }));
    const index = members.findIndex((m) => m.record.id === id);
    return comparisonPrDraft(t, {
      title: head?.record.title ?? "",
      prompt: first?.kind === "user" ? first.text : "",
      candidate: names[index] ?? "",
      candidates: names,
      combined: combined.has(id),
      verdictBy: choice === id && verdictView ? runName(verdictView.record) : null,
      reason,
      checks,
      diff,
    });
  };
  const title = historyOnly ? t("compare.history") : (members[0]?.record.title ?? t("compare.title"));
  const label = historyOnly ? title : t("compare.paneLabel", { title });
  const working = members.some((m) => BUSY.has(m.record.status));
  const changing = merging || combining || checks.running;

  return (
    <section aria-label={label} onMouseDown={() => focusPane(index)} className={cn("@container flex min-w-0 flex-col", focused && "bg-foreground/[0.01]")}>
      <div className="flex min-h-0 grow flex-col gap-2 overflow-y-auto p-3">
        {historyOnly && <ComparisonHistory />}
        {!historyOnly && members.length === 0 && <p className="p-1 text-xs text-muted-foreground">{t("compare.empty")}</p>}
        {!historyOnly && <CompareSummary key={`summary:${group}`} group={group} members={members} blocked={changing || working} />}
        {members.length >= 2 && (
          <VerdictBar
            group={group}
            members={members}
            verdict={verdictView ? { id: verdictView.record.id, pending: verdictPending, choice, answered: answer !== "" } : null}
          />
        )}
        {members.length >= 2 && <ChecksBar checks={checks} busy={merging || combining || working} />}
        {!merged && (
          <CombineCandidates
            key={`combine:${group}`}
            members={members}
            blocked={changing || working}
            onBusy={setCombining}
            onCombined={(record) => setCombined((old) => new Set([...old, record.id]))}
          />
        )}
        {members.map((v, position) => (
          <Row
            key={v.record.id}
            active={active}
            checks={checks.results[v.record.id] && checks.running ? checks.results[v.record.id] : settled(checks.evidence[v.record.id]?.checks?.results ?? [])}
            evidence={checks.evidence[v.record.id]}
            verificationError={checks.errors[v.record.id]}
            verifying={checks.running}
            refreshEvidence={checks.refreshEvidence}
            checking={checks.current[v.record.id]}
            v={v}
            merged={merged}
            recommended={choice === v.record.id}
            number={position + 1}
            title={v.record.title !== title ? v.record.title : undefined}
            mergeBlocked={changing}
            mergeTarget={mergeTarget}
            onMerge={(reason) => merge(v.record.id, reason)}
            combined={combined.has(v.record.id)}
            prDraft={(reason, results, diff) => prDraft(v.record.id, reason, results, diff)}
          />
        ))}
        {mergeError && (
          <p role="alert" className="text-xs whitespace-pre-wrap text-error">
            {mergeError}
          </p>
        )}
        {recordError && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <p role="alert" className="text-error">
              {t("compare.historySaveFailed", { error: recordError.message })}
            </p>
            <Action onClick={() => void retryRecord()} disabled={retrying}>
              {t("compare.historyRetry")}
            </Action>
          </div>
        )}
        {!historyOnly && members.length > 0 && <ComparisonHistory initialRepo={members[0].record.repo_path} collapsible />}
        {merged && !recordError && members.length > 1 && (
          <TrashOthers keep={merged.id} others={members.filter((m) => m.record.id !== merged.id).map((m) => m.record)} />
        )}
      </div>
    </section>
  );
}

/** Ask a reviewer which run to take: it reads every run's diff and numbers, and answers in a session of its own */
function VerdictBar({
  group,
  members,
  verdict,
}: {
  group: string;
  members: SessionView[];
  verdict: { id: string; pending: boolean; choice: string | null; answered: boolean } | null;
}) {
  const t = useT();
  const profiles = useProfilesOf(members[0]?.record.id);
  const names = profiles.map((p) => p.name);
  // A reviewer apart from the runs judges more fairly: start from a profile none of them used
  const [choice, setChoice] = useState<string | null>(null);
  const used = new Set(members.map((m) => m.record.profile));
  const profile = choice && names.includes(choice) ? choice : (names.find((n) => !used.has(n)) ?? names[0] ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = members.some((m) => BUSY.has(m.record.status));

  const ask = async () => {
    setPending(true);
    setError(null);
    try {
      const first = members[0].transcript.items.find((it) => it.kind === "user");
      const facts: [string, string][] = members.map((m) => {
        const sum = totals(m);
        const cost = m.info?.cost ? money(m.info.cost.amount, m.info.cost.currency) : "—";
        const tokenCounts = sum.hasUsage ? `↑${tokens(sum.input)} ↓${tokens(sum.output)}` : "—";
        return [m.record.id, `time ${sum.ms > 0 ? seconds(sum.ms) : "—"} · tokens ${tokenCounts} · cost ${cost}`];
      });
      const id = await api.compareVerdict(group, profile, first?.kind === "user" ? first.text : "", facts);
      useStore.getState().setVerdict(
        group,
        id,
        members.map((m) => m.record.id),
      );
      await useStore.getState().openInPane(id);
    } catch (e) {
      setError(String(e));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5 nested-surface-3 border">
      <div className="flex flex-wrap items-center gap-2">
        <Scale className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="text-xs text-muted-foreground">{t("compare.verdictBy")}</span>
        <Select value={profile} onValueChange={setChoice} disabled={pending}>
          <SelectTrigger size="sm" aria-label={t("compare.verdictBy")} className="min-w-0 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="start">
            {profiles.map((p) => (
              <SelectItem key={p.name} value={p.name}>
                <ProfileOption profile={p} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="grow" />
        <Action
          icon={pending ? <Spinner className="size-3.5" /> : <Scale className="size-3.5" aria-hidden />}
          onClick={() => void ask()}
          disabled={busy || pending || !profile}
          title={busy ? t("compare.verdictBusy") : undefined}
        >
          {t("compare.verdict")}
        </Action>
      </div>
      {verdict ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {verdict.pending ? (
            <span className="flex items-center gap-1.5 text-muted-foreground">
              <Spinner className="size-3.5" />
              {t("compare.verdictRunning")}
            </span>
          ) : verdict.choice ? (
            <span className="flex items-center gap-1.5 font-medium text-working">
              <Check className="size-3.5" aria-hidden />
              {t("compare.verdictChose", { run: runName(members.find((m) => m.record.id === verdict.choice)?.record) })}
            </span>
          ) : (
            <span className="text-muted-foreground">{t("compare.verdictUnclear")}</span>
          )}
          <span className="grow" />
          <Action icon={<ExternalLink className="size-3.5" aria-hidden />} onClick={() => void useStore.getState().openInPane(verdict.id)}>
            {t("compare.verdictOpen")}
          </Action>
        </div>
      ) : (
        <p className="m-0 text-xs leading-relaxed text-muted-foreground">{t("compare.verdictHint")}</p>
      )}
      {error && <p className="m-0 text-xs whitespace-pre-wrap text-error">{error}</p>}
    </div>
  );
}

function Row({
  active,
  v,
  checks,
  evidence,
  verificationError,
  verifying,
  refreshEvidence,
  checking,
  merged,
  recommended,
  number,
  title,
  mergeBlocked,
  mergeTarget,
  onMerge,
  combined,
  prDraft,
}: {
  active: boolean;
  v: SessionView;
  /** How the verification commands went in this run's worktree, and the one now running */
  checks: VerifyResult[];
  evidence?: CandidateEvidence;
  verificationError?: string;
  verifying: boolean;
  refreshEvidence: () => void;
  checking?: string;
  merged: { id: string; target: string } | null;
  /** The verdict names this run to take */
  recommended: boolean;
  number: number;
  title?: string;
  mergeBlocked: boolean;
  /** Where a merge goes (the branch checked out in the original repository), once known */
  mergeTarget: string | null;
  onMerge: (reason: string) => Promise<boolean>;
  /** Made by combining other candidates here, so already chosen: a PR can be opened without the merge step */
  combined: boolean;
  prDraft: (reason: string, checks: VerifyResult[], diff: DiffSum | null) => Promise<{ title: string; body: string }>;
}) {
  const t = useT();
  const r = v.record;
  const sum = totals(v);
  const diff = useDiff(r.id, r.status, active);
  const busy = BUSY.has(r.status);
  const asking = isAsking(v);
  const st = STATUS[r.status];
  // Taking this candidate: by merging (asks for a reason first) or by opening a PR
  const [panel, setPanel] = useState<"merge" | "pr" | null>(null);
  const confirm = panel === "merge";
  const setConfirm = (on: boolean) => setPanel(on ? "merge" : null);
  // The PR made here: its link, and its state when the lookup found it
  const [created, setCreated] = useState<{ url: string; pr: PullRequest | null } | null>(null);
  const { pr, error: prError, retry: retryPr } = useCandidatePr(r, active, created?.pr ?? null);
  const [reason, setReason] = useState("");
  const { openInPane, openDiff } = useStore.getState();
  const isMerged = merged?.id === r.id;
  const profile = runName(r);
  const outdatedChecks = !verifying && evidence?.checks && evidence.checks.revision !== evidence.revision;
  // The same words as the Git pane's merge
  const mergeLabel = mergeTarget ? t("diff.mergeInto", { target: mergeTarget }) : t("compare.merge");
  const nothing = !diff || diff.files === 0;
  // Offered once this candidate is chosen (the merge step is open) or was made by combining, while it has no PR
  const canPr = !merged && !pr && !created && !!r.worktree_path;
  // One it may have already is not made a second time
  const prUnknown = pr === undefined;
  const prAction = (
    <Action
      icon={<GitPullRequest className="size-3.5" aria-hidden />}
      onClick={() => setPanel("pr")}
      disabled={mergeBlocked || busy || nothing || prUnknown}
      title={busy ? t("compare.prBusy") : nothing ? t("compare.mergeNothing") : prUnknown ? (prError ?? t("pane.gitWhyPrLoading")) : undefined}
    >
      {t("pane.gitCreatePr")}
    </Action>
  );

  return (
    <div className={cn("flex flex-col gap-2 nested-surface-3 border", (isMerged || recommended) && "border-working/40")}>
      <div className="flex min-w-0 items-center gap-2">
        <ProviderLogo agent={r.agent} className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate font-medium" title={title}>
          {t("compare.summaryCandidate", { number, profile })}
        </span>
        <span
          className={cn(
            "flex shrink-0 items-center gap-1 text-xs",
            r.status === "idle" || r.status === "suspended" || r.status === "closed" ? "text-muted-foreground" : st.color,
          )}
        >
          <StatusIcon status={r.status} chat={r.chat} asking={asking} className="size-3" />
          {t(statusLabelKey(r.status, r.chat, asking))}
        </span>
        <span className="grow" />
        {recommended && !isMerged && (
          <span className="flex shrink-0 items-center gap-1 text-xs text-working">
            <Scale className="size-3.5" aria-hidden />
            {t("compare.verdictBadge")}
          </span>
        )}
        {isMerged && (
          <span className="flex shrink-0 items-center gap-1 text-xs text-working">
            <Check className="size-3.5" aria-hidden />
            {t("compare.mergedInto", { target: merged.target })}
          </span>
        )}
      </div>
      {title && (
        <p className="m-0 truncate text-xs text-muted-foreground" title={title}>
          {title}
        </p>
      )}
      <dl className="m-0 grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-x-4 gap-y-1 text-xs">
        <Fact label={t("compare.time")}>{sum.ms > 0 ? seconds(sum.ms) : "—"}</Fact>
        <Fact label={t("compare.tokens")}>{sum.hasUsage ? `↑${tokens(sum.input)} ↓${tokens(sum.output)}` : "—"}</Fact>
        <Fact label={t("compare.cost")}>{v.info?.cost ? money(v.info.cost.amount, v.info.cost.currency) : "—"}</Fact>
        <Fact label={t("compare.changes")}>
          {diff ? (
            <>
              <span className="text-working">+{diff.added}</span> <span className="text-error">−{diff.removed}</span>{" "}
              <span className="text-muted-foreground">{t("compare.files", { count: diff.files })}</span>
            </>
          ) : (
            "—"
          )}
        </Fact>
      </dl>
      {outdatedChecks && (
        <p role="status" className="m-0 text-xs text-muted-foreground">
          {t(evidence?.revision ? "compare.checksStale" : "compare.evidenceUnavailable")}
        </p>
      )}
      {verificationError && (
        <p role="alert" className="m-0 text-xs text-error">
          {verificationError}
        </p>
      )}
      <CheckResults results={checks} current={checking} historical={!!outdatedChecks} />
      {(pr || created) && <CandidatePrState pr={pr ?? undefined} url={created?.url ?? null} title={r.title} />}
      {prError && (pr || (canPr && (panel || combined))) && <PrFailed error={prError} onRetry={retryPr} />}
      <div className="flex flex-wrap items-center gap-1">
        <Action icon={<ExternalLink className="size-3.5" aria-hidden />} onClick={() => void openInPane(r.id, undefined, `session:${r.id}`)}>
          {t("compare.open")}
        </Action>
        <Action icon={<GitBranch className="size-3.5" aria-hidden />} onClick={() => openDiff(r.id, "session")}>
          {t("compare.diff")}
        </Action>
        <span className="grow" />
        {panel === "pr" && canPr ? (
          <CandidatePrForm
            r={r}
            base={mergeTarget}
            draft={() => prDraft(reason, checks, diff)}
            blocked={mergeBlocked || busy || prUnknown}
            onCancel={() => setPanel(null)}
            onCreated={(url, found) => {
              setCreated({ url, pr: found });
              setPanel(null);
            }}
          />
        ) : (
          !merged &&
          (confirm ? (
            <div className="flex basis-full flex-wrap items-center gap-2 border-t pt-2">
              <label className="flex w-full flex-col gap-1 text-xs">
                {t("compare.reasonOptional")}
                <Textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={2000} disabled={mergeBlocked} />
              </label>
              <span className="grow text-xs text-muted-foreground">{t("compare.mergeConfirm")}</span>
              <Action
                icon={<GitMerge className="size-3.5" aria-hidden />}
                onClick={() =>
                  void onMerge(reason).then((ok) => {
                    if (ok) setConfirm(false);
                  })
                }
                disabled={mergeBlocked || busy}
                primary
              >
                {mergeLabel}
              </Action>
              {canPr && prAction}
              <Action onClick={() => setConfirm(false)} disabled={mergeBlocked}>
                {t("sessionMenu.cancel")}
              </Action>
            </div>
          ) : (
            <>
              {combined && canPr && prAction}
              <Action
                icon={<GitMerge className="size-3.5" aria-hidden />}
                onClick={() => setConfirm(true)}
                primary={recommended}
                disabled={mergeBlocked || busy || nothing}
                title={busy ? t("compare.mergeBusy") : nothing ? t("compare.mergeNothing") : undefined}
              >
                {mergeLabel}
              </Action>
            </>
          ))
        )}
      </div>
      <CompareReview candidate={r} evidence={evidence} onEvidenceChanged={refreshEvidence} blocked={mergeBlocked || busy || !!merged || !r.worktree_path} />
    </div>
  );
}

/** After one is taken in: the others go to the trash together (restorable from there) */
function TrashOthers({ keep, others }: { keep: string; others: SessionRecord[] }) {
  const t = useT();
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  void keep;
  if (done) return null;
  return (
    <div className="flex items-center gap-2 px-1 text-xs">
      <span className="grow text-muted-foreground">{t("compare.trashOthersHint", { count: others.length })}</span>
      <Action
        icon={<Trash2 className="size-3.5" aria-hidden />}
        onClick={() =>
          void Promise.all(others.map((o) => useStore.getState().trashSession(o.id))).then(
            () => setDone(true),
            (e) => setError(String(e)),
          )
        }
      >
        {t("compare.trashOthers")}
      </Action>
      {error && <span className="text-error">{error}</span>}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="m-0 truncate font-mono tabular">{children}</dd>
    </div>
  );
}
