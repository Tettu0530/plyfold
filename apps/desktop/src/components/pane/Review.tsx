// Review: a second agent reads the session's diff after each turn (read-only) and lists what it finds.
// Chosen per session from the header; the reviewer's answers open as a column at the pane's right edge, like the side chat

import { ChevronDown, RefreshCw, ScanSearch, X } from "lucide-react";
import { useMemo, useState } from "react";

import { Select as SelectPrimitive } from "radix-ui";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { panelModeOf, useStore } from "@/state/store";
import { ProfileOption, ProviderLogo, profileTitle } from "../icons";
import { Composer } from "./Composer";
import { ColumnResizer } from "./columnLayout";
import { SIDE_MIN, useSideColumnWidth } from "./sideColumn";
import { Transcript } from "./Transcript";

const OFF = "__off__";

/** Header button: pick the profile that reviews this session after each turn, or none */
export function ReviewButton({ mainId, showLabel = false }: { mainId: string; showLabel?: boolean }) {
  const t = useT();
  const reviewer = useStore((s) => s.sessions[mainId]?.record.reviewer ?? null);
  const panelOpen = useStore((s) => panelModeOf(s.settings) !== "legacy" && s.sidePanels[mainId]?.tab === "review");
  const profiles = useStore((s) => s.profiles);

  const onChange = (v: string) => {
    const legacy = panelModeOf(useStore.getState().settings) === "legacy";
    if (v === OFF) {
      void api.setReviewer(mainId, null);
      if (!legacy && useStore.getState().sidePanels[mainId]?.tab === "review") {
        useStore.getState().closeSidePanel(mainId);
      }
    } else {
      void api.setReviewer(mainId, v);
      if (!legacy) useStore.getState().openSidePanel(mainId, { tab: "review" });
    }
  };

  return (
    <Select value={reviewer ?? OFF} onValueChange={onChange}>
      {/* The bare trigger, so it looks like the header's other buttons (the styled one brings a box, a height and a chevron) */}
      <SelectPrimitive.Trigger
        aria-label={t("side.review")}
        title={reviewer ? t("side.reviewBy", { profile: reviewer }) : t("side.review")}
        className={cn(
          "flex h-6 items-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          showLabel ? "w-full gap-2 px-1.5 text-xs" : "w-6 justify-center",
          (reviewer || panelOpen) && "bg-accent text-foreground",
        )}
      >
        <ScanSearch className="size-3.5" aria-hidden />
        {showLabel && t("side.review")}
      </SelectPrimitive.Trigger>
      <SelectContent position="popper" align="end" sideOffset={6} className={cn("z-[58]")}>
        <SelectItem value={OFF}>{t("side.reviewOff")}</SelectItem>
        {profiles.map((p) => (
          <SelectItem key={p.name} value={p.name}>
            <ProfileOption profile={p} />
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function ReviewColumn({ mainId, pane }: { mainId: string; pane: React.RefObject<HTMLElement | null> }) {
  const on = useStore((s) => !!s.sessions[mainId]?.record.reviewer);
  const [width, setWidth, resetWidth] = useSideColumnWidth(pane, "plyfold.reviewWidth");
  if (!on) return null;
  return (
    <div style={{ width }} data-drop-scope className="relative flex shrink-0 flex-col border-l">
      <ColumnResizer edge="left" width={width} min={SIDE_MIN} onChange={setWidth} onReset={resetWidth} />
      <div className="flex min-h-0 grow flex-col overflow-hidden">
        <ReviewBody mainId={mainId} />
      </div>
    </div>
  );
}

export function ReviewBody({ mainId, embedded = false }: { mainId: string; embedded?: boolean }) {
  const t = useT();
  const reviewer = useStore((s) => s.sessions[mainId]?.record.reviewer ?? null);
  const records = useStore((s) => s.records);
  const review = useMemo(() => Object.values(records).find((r) => r.review && !r.chat && r.side_of === mainId), [mainId, records]);
  const view = useStore((s) => (review ? s.sessions[review.id] : undefined));
  const queue = useStore((s) => (view ? s.queues[view.record.id] : undefined));
  const profiles = useStore((s) => s.profiles);
  const profile = profiles.find((p) => p.name === reviewer);
  const { submitPrompt, cancel, setCategory, unqueue, sendQueuedNow, insertIntoComposer } = useStore.getState();
  const [error, setError] = useState<string | null>(null);
  const r = view?.record;
  // The prompts that carry the diff are long; the answers are what matters here
  const items = view?.transcript.items.filter((i) => !(i.kind === "user" && i.text.includes("~~~~diff"))) ?? [];

  // A finding goes to the reviewed session as a follow-up
  const sendBack = (review: string) => {
    const text = t("side.sendBackPrompt", { review });
    submitPrompt(mainId, text);
  };

  const reviewNow = () => {
    setError(null);
    api.reviewNow(mainId).then(
      (id) => !id && setError(t("side.reviewNothing")),
      (e) => setError(String(e)),
    );
  };

  if (embedded && !reviewer) {
    return (
      <div className="flex flex-col gap-3 p-3 text-xs">
        <Select value={OFF} onValueChange={(v) => v !== OFF && void api.setReviewer(mainId, v)}>
          <SelectTrigger size="sm" aria-label={t("side.selectReviewer")} className="w-full text-xs">
            <SelectValue placeholder={t("side.selectReviewer")} />
          </SelectTrigger>
          <SelectContent position="popper" align="start" sideOffset={4} className="z-[58]">
            <SelectItem value={OFF}>{t("side.selectReviewer")}</SelectItem>
            {profiles.map((p) => (
              <SelectItem key={p.name} value={p.name}>
                <ProfileOption profile={p} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="m-0 leading-relaxed text-muted-foreground">{t("side.reviewHint")}</p>
      </div>
    );
  }

  return (
    <>
      {embedded ? (
        <div className="flex h-8 shrink-0 items-center gap-1.5 border-b pr-1.5 pl-2">
          <Select value={reviewer ?? OFF} onValueChange={(v) => void api.setReviewer(mainId, v === OFF ? null : v)}>
            <SelectPrimitive.Trigger
              aria-label={t("side.review")}
              title={reviewer ? t("side.reviewBy", { profile: reviewer }) : t("side.review")}
              className="flex h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              {profile && <ProviderLogo agent={profile.agent} className="size-3 shrink-0" />}
              <span className="truncate">{profile ? profileTitle(profile) : reviewer}</span>
              <ChevronDown className="size-3 shrink-0 opacity-60" aria-hidden />
            </SelectPrimitive.Trigger>
            <SelectContent position="popper" align="start" sideOffset={4} className="z-[58]">
              <SelectItem value={OFF}>{t("side.reviewOff")}</SelectItem>
              {profiles.map((p) => (
                <SelectItem key={p.name} value={p.name}>
                  <ProfileOption profile={p} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="grow" />
          <button
            type="button"
            aria-label={t("side.reviewNow")}
            title={t("side.reviewNow")}
            disabled={!!view?.transcript.inTurn}
            onClick={reviewNow}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <RefreshCw className="size-3.5" aria-hidden />
          </button>
        </div>
      ) : (
        <div className="flex h-9 shrink-0 items-center gap-2 border-b pr-1.5 pl-3">
          <ScanSearch className="size-3.5 text-muted-foreground" aria-hidden />
          <span className="font-medium">{t("side.reviewTitle")}</span>
          {profile && <ProviderLogo agent={profile.agent} className="size-3 text-muted-foreground" />}
          <span className="truncate text-xs text-muted-foreground">{profile && profileTitle(profile)}</span>
          <span className="grow" />
          <button
            type="button"
            aria-label={t("side.reviewNow")}
            title={t("side.reviewNow")}
            disabled={!!view?.transcript.inTurn}
            onClick={reviewNow}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <RefreshCw className="size-3.5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label={t("side.reviewStop")}
            title={t("side.reviewStop")}
            onClick={() => void api.setReviewer(mainId, null)}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      )}
      {error && <p className="mx-3 mt-3 text-xs whitespace-pre-wrap text-muted-foreground">{error}</p>}
      {!view || !r ? (
        <p className="mx-3 mt-3 text-xs leading-relaxed text-muted-foreground">{t("side.reviewHint")}</p>
      ) : (
        <>
          <Transcript
            items={items}
            info={view.info}
            liveSessionId={r.id}
            streaming={r.status === "working"}
            busy={view.transcript.inTurn}
            compact
            commands={view.info?.commands ?? []}
            base={r.worktree_path ?? r.repo_path ?? undefined}
            onQuote={{ label: t("side.quote"), run: (text) => insertIntoComposer(mainId, text) }}
            onSendBack={{ label: t("side.sendBack"), run: sendBack }}
          />
          <Composer
            scope={r.id}
            agent={r.agent}
            info={view.info}
            disabled={r.status === "starting"}
            busy={view.transcript.inTurn}
            placeholder={t("side.reviewPlaceholder")}
            onSend={(text, attachments) => submitPrompt(r.id, text, attachments)}
            queue={queue ?? []}
            onUnqueue={(k) => unqueue(r.id, k)}
            onSendQueued={(key) => sendQueuedNow(r.id, key)}
            onStop={() => void cancel(r.id)}
            root={r.worktree_path ?? r.repo_path}
            commands={view.info?.commands ?? []}
            noPickers
            onSet={(c, v) => void setCategory(r.id, c, v)}
          />
        </>
      )}
    </>
  );
}
