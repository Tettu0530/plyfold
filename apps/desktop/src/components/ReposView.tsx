// Repositories screen, opened from the rail: per repository, what a new worktree gets (files copied in, a setup script), which kinds of
// tool calls are allowed without asking, and how its sessions are reviewed (rules, and a reviewer from the start)
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderGit2, FolderOpen, Folders, Search, Settings2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useStore } from "@/state/store";
import { useT, type MessageKey } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { parseCommands } from "@/lib/checks";
import type { AppSettings, RepoEntry, RepoSettings as Settings } from "@/lib/types";
import { cn } from "@/lib/utils";
import { ProfileOption } from "./icons";
import { Part, Row, SaveError, Screen, useChangeSetting } from "./Screen";
import { WorktreeCleanup } from "./WorktreeCleanup";

const KINDS: { value: string; label: MessageKey }[] = [
  { value: "read", label: "settings.allowRead" },
  { value: "edit", label: "settings.allowEdit" },
  { value: "execute", label: "settings.allowExecute" },
  { value: "fetch", label: "settings.allowFetch" },
];

const NO_REVIEWER = "__none__";
/** Fewer than this are seen at once: no search */
const SEARCH_FROM = 8;
const ITEM = "flex w-full gap-2 rounded-md px-2 text-left hover:bg-accent";
const base = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** Something other than the defaults is set for it */
const configured = (s: Settings) => !!(s.name || s.setup || s.copy.length || s.allow.length || s.review || s.reviewer || s.checks?.length);

/** The repositories worked in, latest first, and beside them the settings of the one picked. With none picked: what goes for all */
export function ReposView() {
  const t = useT();
  const open = useStore((s) => s.reposView?.repo ?? null);
  const pick = useStore((s) => s.openRepos);
  const close = useStore((s) => s.closeRepos);
  const { change, error, setError } = useChangeSetting();
  const [repos, setRepos] = useState<RepoEntry[] | null>(null);
  const [query, setQuery] = useState("");
  const records = useStore((s) => s.records);
  useEffect(() => {
    if (!inTauri) return setRepos([]);
    api.listRepos().then(setRepos, (e) => setError(String(e)));
  }, [setError]);
  const shown = useMemo(() => {
    const last: Record<string, number> = {};
    for (const r of Object.values(records)) if (r.repo_path) last[r.repo_path] = Math.max(last[r.repo_path] ?? 0, r.updated_at);
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (repos ?? [])
      .filter((r) => words.every((w) => `${r.settings.name}\n${r.path}`.toLowerCase().includes(w)))
      .sort((a, b) => (last[b.path] ?? 0) - (last[a.path] ?? 0) || a.path.localeCompare(b.path));
  }, [repos, records, query]);
  const current = repos?.find((r) => r.path === open);
  const save = (path: string, settings: Settings) => {
    setRepos((rs) => rs && rs.map((r) => (r.path === path ? { ...r, settings } : r)));
    api.saveRepoSettings(path, settings).then(
      () => {
        setError(null);
        void useStore.getState().loadRepoNames();
      },
      (e) => setError(String(e)),
    );
  };
  return (
    <Screen title={t("settings.sectionRepos")} onClose={close}>
      <div className="flex min-h-0 grow">
        <nav aria-label={t("settings.sectionRepos")} className="flex w-64 shrink-0 flex-col gap-2 border-r py-3">
          {repos && repos.length > SEARCH_FROM && (
            <div className="relative mx-2 shrink-0">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("settings.reposSearch")}
                aria-label={t("settings.reposSearch")}
                className="h-8 pl-7"
              />
            </div>
          )}
          <ul className="m-0 flex min-h-0 list-none flex-col gap-0.5 overflow-y-auto px-2 py-0.5">
            <li>
              <button type="button" aria-current={!current} onClick={() => pick()} className={cn(ITEM, "h-8 items-center", !current && "bg-accent")}>
                <Folders className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 truncate">{t("settings.reposAll")}</span>
              </button>
            </li>
            {shown.map((r) => (
              <li key={r.path}>
                <button
                  type="button"
                  aria-current={r === current}
                  onClick={() => pick(r.path)}
                  title={r.path}
                  className={cn(ITEM, "items-start py-1.5", r === current && "bg-accent")}
                >
                  <FolderGit2 className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex min-w-0 grow flex-col">
                    <span className="truncate">{r.settings.name || base(r.path)}</span>
                    <span className="truncate font-mono text-xs text-muted-foreground">{r.path}</span>
                  </span>
                  {configured(r.settings) && (
                    <Settings2 className="mt-1 size-3.5 shrink-0 text-muted-foreground" role="img" aria-label={t("settings.repoConfigured")} />
                  )}
                </button>
              </li>
            ))}
          </ul>
          {repos && shown.length === 0 && (
            <p className="px-4 text-xs leading-relaxed text-muted-foreground">{t(repos.length === 0 ? "settings.reposEmpty" : "settings.reposNoMatch")}</p>
          )}
        </nav>
        <div key={current?.path} className="min-h-0 min-w-0 grow overflow-y-auto">
          <div className="mx-auto flex max-w-[640px] min-w-0 flex-col gap-5 px-6 py-8">
            {current ? (
              <>
                <div className="flex flex-col gap-1">
                  <h2 className="text-base font-medium">{current.settings.name || base(current.path)}</h2>
                  <span className="font-mono text-xs break-all text-muted-foreground select-text">{current.path}</span>
                </div>
                <RepoForm folder={base(current.path)} settings={current.settings} onSave={(settings) => save(current.path, settings)} />
              </>
            ) : (
              // One asked for is not known before the list is read
              repos && <AllRepos change={change} />
            )}
            <SaveError error={error} />
          </div>
        </div>
      </div>
    </Screen>
  );
}

/** What goes for every repository: where clones go, and the worktrees */
function AllRepos({ change }: { change: (patch: Partial<AppSettings>) => void }) {
  const t = useT();
  const settings = useStore((s) => s.settings);
  return (
    <>
      <h2 className="text-base font-medium">{t("settings.reposAll")}</h2>
      <Part title={t("settings.sectionClones")}>
        <Row label={t("settings.cloneDir")} detail={<span className="font-mono break-all">{settings.clone_dir || "~/Plyfold"}</span>}>
          <div className="flex gap-2">
            {settings.clone_dir && (
              <button type="button" onClick={() => change({ clone_dir: "" })} className="h-8 rounded-lg px-3 text-muted-foreground hover:bg-accent">
                {t("settings.cloneDirReset")}
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                void openDialog({ directory: true, multiple: false, title: t("settings.cloneDir") }).then(
                  (dir) => typeof dir === "string" && dir && change({ clone_dir: dir }),
                  () => {},
                )
              }
              className="flex h-8 items-center gap-1.5 rounded-lg border border-input px-3 hover:bg-accent"
            >
              <FolderOpen className="size-3.5" aria-hidden />
              {t("settings.cloneDirChange")}
            </button>
          </div>
        </Row>
      </Part>
      <Part title={t("settings.sectionWorktrees")}>
        <Row label={t("settings.cleanup")} htmlFor="st-cleanup" detail={t("settings.cleanupDetail")}>
          <Switch id="st-cleanup" checked={settings.cleanup_after_merge} onCheckedChange={(v) => change({ cleanup_after_merge: v })} />
        </Row>
        <WorktreeCleanup />
      </Part>
    </>
  );
}

function RepoForm({ folder, settings, onSave }: { folder: string; settings: Settings; onSave: (s: Settings) => void }) {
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
      <Field id="repo-name" label={t("settings.repoName")}>
        <Input
          id="repo-name"
          value={name}
          placeholder={folder}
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
      <Field id="repo-review" label={t("settings.repoReview")}>
        <Textarea
          id="repo-review"
          value={review}
          placeholder={t("settings.repoReviewPlaceholder")}
          onChange={(e) => setReview(e.target.value)}
          onBlur={() => review.trim() !== (settings.review ?? "").trim() && onSave({ ...settings, review: review.trim() })}
          className="min-h-20 text-xs"
        />
      </Field>
      <Field id="repo-reviewer" label={t("settings.repoReviewer")}>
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
        <span className="font-medium">{t("settings.repoAllow")}</span>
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

function Field({ id, label, detail, children }: { id: string; label: string; detail?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="font-medium">
          {label}
        </label>
        {detail && <span className="text-xs leading-relaxed text-muted-foreground">{detail}</span>}
      </div>
      {children}
    </div>
  );
}
