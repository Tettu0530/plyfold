// Settings → Repositories: per repository, what a new worktree gets (files copied in, a setup script), which kinds of
// tool calls are allowed without asking, and how its sessions are reviewed (rules, and a reviewer from the start)
import { ChevronLeft, ChevronRight, FolderGit2, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useStore } from "@/state/store";
import { useT, type MessageKey } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { parseCommands } from "@/lib/checks";
import type { RepoEntry, RepoSettings as Settings } from "@/lib/types";
import { ProfileOption } from "./icons";

const KINDS: { value: string; label: MessageKey }[] = [
  { value: "read", label: "settings.allowRead" },
  { value: "edit", label: "settings.allowEdit" },
  { value: "execute", label: "settings.allowExecute" },
  { value: "fetch", label: "settings.allowFetch" },
];

const NO_REVIEWER = "__none__";
/** Fewer than this are seen at once: no search */
const SEARCH_FROM = 8;
const base = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** Something other than the defaults is set for it */
const configured = (s: Settings) => !!(s.name || s.setup || s.copy.length || s.allow.length || s.review || s.reviewer || s.checks?.length);

/** The repositories worked in, latest first. One opens on a page of its own, so the list stays short of its settings */
export function RepoSettings({ open, onOpen, onError }: { open: string | null; onOpen: (path: string | null) => void; onError: (e: string | null) => void }) {
  const t = useT();
  const [repos, setRepos] = useState<RepoEntry[] | null>(null);
  const [query, setQuery] = useState("");
  const records = useStore((s) => s.records);
  useEffect(() => {
    if (!inTauri) return setRepos([]);
    api.listRepos().then(setRepos, (e) => onError(String(e)));
  }, [onError]);
  const shown = useMemo(() => {
    const last: Record<string, number> = {};
    for (const r of Object.values(records)) if (r.repo_path) last[r.repo_path] = Math.max(last[r.repo_path] ?? 0, r.updated_at);
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (repos ?? [])
      .filter((r) => words.every((w) => `${r.settings.name}\n${r.path}`.toLowerCase().includes(w)))
      .sort((a, b) => (last[b.path] ?? 0) - (last[a.path] ?? 0) || a.path.localeCompare(b.path));
  }, [repos, records, query]);
  if (!repos) return null;
  const current = repos.find((r) => r.path === open);
  if (current) {
    const save = (settings: Settings) => {
      setRepos((rs) => rs && rs.map((r) => (r.path === current.path ? { ...r, settings } : r)));
      api.saveRepoSettings(current.path, settings).then(
        () => {
          onError(null);
          void useStore.getState().loadRepoNames();
        },
        (e) => onError(String(e)),
      );
    };
    return (
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-1 border-b pb-5">
          <button
            type="button"
            onClick={() => onOpen(null)}
            className="-ml-1 flex h-7 items-center gap-1 self-start rounded-md pr-2 pl-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ChevronLeft className="size-4" aria-hidden />
            {t("settings.reposAll")}
          </button>
          <h3 className="text-sm font-medium">{current.settings.name || base(current.path)}</h3>
          <span className="font-mono text-xs break-all text-muted-foreground select-text">{current.path}</span>
        </div>
        <RepoForm key={current.path} settings={current.settings} onSave={save} />
      </div>
    );
  }
  if (repos.length === 0) return <p className="text-xs leading-relaxed text-muted-foreground">{t("settings.reposEmpty")}</p>;
  return (
    <div className="flex flex-col gap-3">
      {repos.length > SEARCH_FROM && (
        <div className="relative">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" aria-hidden />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("settings.reposSearch")}
            aria-label={t("settings.reposSearch")}
            className="pl-8"
          />
        </div>
      )}
      {shown.length === 0 && <p className="text-xs text-muted-foreground">{t("settings.reposNoMatch")}</p>}
      <ul aria-label={t("settings.sectionRepos")} className="m-0 flex max-h-80 list-none flex-col gap-0.5 overflow-y-auto p-0">
        {shown.map((r) => (
          <li key={r.path}>
            <button type="button" onClick={() => onOpen(r.path)} className="flex h-9 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-accent">
              <FolderGit2 className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="max-w-[50%] shrink-0 truncate font-medium">{r.settings.name || base(r.path)}</span>
              <span className="min-w-0 grow truncate font-mono text-xs text-muted-foreground" title={r.path}>
                {r.path}
              </span>
              {configured(r.settings) && <span className="shrink-0 text-xs text-muted-foreground">{t("settings.repoConfigured")}</span>}
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function RepoForm({ settings, onSave }: { settings: Settings; onSave: (s: Settings) => void }) {
  const t = useT();
  const [name, setName] = useState(settings.name ?? "");
  const [setup, setSetup] = useState(settings.setup);
  const [copy, setCopy] = useState(settings.copy.join("\n"));
  const [review, setReview] = useState(settings.review ?? "");
  const [checks, setChecks] = useState((settings.checks ?? []).join("\n"));
  const profiles = useStore((s) => s.profiles);
  const lines = (v: string) =>
    v
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  return (
    <div className="flex flex-col gap-5">
      <Field id="repo-name" label={t("settings.repoName")} detail={t("settings.repoNameDetail")}>
        <Input
          id="repo-name"
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name.trim() !== (settings.name ?? "") && onSave({ ...settings, name: name.trim() })}
        />
      </Field>
      <Field id="repo-setup" label={t("settings.repoSetup")} detail={t("settings.repoSetupDetail")}>
        <Textarea
          id="repo-setup"
          value={setup}
          spellCheck={false}
          placeholder="npm install"
          onChange={(e) => setSetup(e.target.value)}
          onBlur={() => setup !== settings.setup && onSave({ ...settings, setup })}
          className="min-h-20 font-mono text-xs"
        />
      </Field>
      <Field id="repo-copy" label={t("settings.repoCopy")} detail={t("settings.repoCopyDetail")}>
        <Textarea
          id="repo-copy"
          value={copy}
          spellCheck={false}
          placeholder={".env\n.env.local"}
          onChange={(e) => setCopy(e.target.value)}
          onBlur={() => {
            const next = lines(copy);
            if (next.join("\n") !== settings.copy.join("\n")) onSave({ ...settings, copy: next });
          }}
          className="min-h-16 font-mono text-xs"
        />
      </Field>
      <Field id="repo-checks" label={t("settings.repoChecks")} detail={t("settings.repoChecksDetail")}>
        <Textarea
          id="repo-checks"
          value={checks}
          spellCheck={false}
          placeholder={"npm test\nnpm run build"}
          onChange={(e) => setChecks(e.target.value)}
          onBlur={() => {
            const next = parseCommands(checks);
            if (next.join("\n") !== (settings.checks ?? []).join("\n")) onSave({ ...settings, checks: next });
          }}
          className="min-h-16 font-mono text-xs"
        />
      </Field>
      <Field id="repo-review" label={t("settings.repoReview")} detail={t("settings.repoReviewDetail")}>
        <Textarea
          id="repo-review"
          value={review}
          placeholder={t("settings.repoReviewPlaceholder")}
          onChange={(e) => setReview(e.target.value)}
          onBlur={() => review.trim() !== (settings.review ?? "").trim() && onSave({ ...settings, review: review.trim() })}
          className="min-h-20 text-xs"
        />
      </Field>
      <Field id="repo-reviewer" label={t("settings.repoReviewer")} detail={t("settings.repoReviewerDetail")}>
        <Select value={settings.reviewer || NO_REVIEWER} onValueChange={(v) => onSave({ ...settings, reviewer: v === NO_REVIEWER ? "" : v })}>
          <SelectTrigger id="repo-reviewer" className="w-full max-w-64">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="start">
            <SelectItem value={NO_REVIEWER}>{t("settings.repoReviewerNone")}</SelectItem>
            {profiles.map((p) => (
              <SelectItem key={p.name} value={p.name}>
                <ProfileOption profile={p} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <span className="font-medium">{t("settings.repoAllow")}</span>
          <span className="text-xs leading-relaxed text-muted-foreground">{t("settings.repoAllowDetail")}</span>
        </div>
        {KINDS.map((k) => (
          <label key={k.value} htmlFor={`repo-allow-${k.value}`} className="flex items-center justify-between gap-6">
            <span>{t(k.label)}</span>
            <Switch
              id={`repo-allow-${k.value}`}
              checked={settings.allow.includes(k.value)}
              onCheckedChange={(on) => onSave({ ...settings, allow: on ? [...settings.allow, k.value] : settings.allow.filter((a) => a !== k.value) })}
            />
          </label>
        ))}
      </div>
    </div>
  );
}

function Field({ id, label, detail, children }: { id: string; label: string; detail: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="font-medium">
          {label}
        </label>
        <span className="text-xs leading-relaxed text-muted-foreground">{detail}</span>
      </div>
      {children}
    </div>
  );
}
