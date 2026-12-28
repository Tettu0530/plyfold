// Starting a draft from a GitHub link: read what it points at, clone the repository (or use the clone that is here), and
// set the draft to start from it. Kept outside the popover, so a clone goes on while the popover is closed
import { create } from "zustand";

import { api, onGithubClone } from "@/lib/api";
import type { GithubCloneProgress, GithubItem, GithubLink } from "@/lib/types";
import { askTrust } from "@/state/repoTrust";
import { useStore } from "@/state/store";

export interface GithubStart {
  open: boolean;
  text: string;
  /** What the link points at; null until it is read, or when the text is no such link */
  link: GithubLink | null;
  item: GithubItem | null;
  /** Why the issue or pull request could not be read. The repository can still be used */
  itemError: string | null;
  reading: boolean;
  busy: "cloning" | "preparing" | null;
  progress: GithubCloneProgress | null;
  error: string | null;
  /** The repository is set in the draft, and this command would install its dependencies */
  suggest: { repo: string; command: string } | null;
}

const EMPTY: GithubStart = {
  open: false,
  text: "",
  link: null,
  item: null,
  itemError: null,
  reading: false,
  busy: null,
  progress: null,
  error: null,
  suggest: null,
};

export const useGithubStarts = create<Record<string, GithubStart>>(() => ({}));

const of = (id: string) => useGithubStarts.getState()[id] ?? EMPTY;
const patch = (id: string, next: Partial<GithubStart>) => useGithubStarts.setState({ [id]: { ...of(id), ...next } });

export const useGithubStart = (id: string) => useGithubStarts((s) => s[id] ?? EMPTY);

/** Whether this looks like a link to GitHub, rather than a folder. What it points at is read by the app */
export const isGithubLink = (text: string) =>
  /^(https?:\/\/(www\.)?github\.com\/|github\.com\/|(ssh:\/\/)?git@github\.com[:/])[^/\s]+\/[^/\s]+/i.test(text.trim());

/** What an issue or a pull request puts in the message box. The person reads it before sending */
export function itemPrompt(link: GithubLink, item: GithubItem): string {
  const parts = link.target.kind === "issue" ? [item.title, item.body.trim(), item.url] : [item.title, item.url];
  return parts.filter(Boolean).join("\n\n");
}

export function openGithub(id: string, open: boolean) {
  patch(id, { open });
}

export function setGithubText(id: string, text: string) {
  if (of(id).busy) return;
  patch(id, { ...EMPTY, open: true, text, reading: isGithubLink(text) });
}

/** Read the link in the box. What arrives after the text changed is dropped */
export async function readGithubLink(id: string) {
  const { text } = of(id);
  if (!isGithubLink(text)) return;
  const current = () => of(id).text === text && !of(id).busy;
  patch(id, { reading: true, error: null });
  try {
    const link = await api.githubLink(text);
    if (!current()) return;
    const needsItem = link.target.kind === "issue" || link.target.kind === "pull";
    patch(id, { link, reading: needsItem });
    if (!needsItem) return;
  } catch (e) {
    if (current()) patch(id, { link: null, reading: false, error: String(e) });
    return;
  }
  try {
    const item = await api.githubItem(text);
    if (current()) patch(id, { item, itemError: null, reading: false });
  } catch (e) {
    if (current()) patch(id, { item: null, itemError: String(e), reading: false });
  }
}

/** Clone the repository unless it is here, and set the draft to start from the link */
export async function startFromGithub(id: string) {
  const { link, item, text, busy, reading } = of(id);
  if (!link || busy || reading) return;
  let path = link.existing;
  try {
    if (!path) {
      stopped.delete(id);
      patch(id, { busy: "cloning", progress: null, error: null });
      const off = await onGithubClone((e) => e.id === id && patch(id, { progress: e }));
      try {
        path = await api.githubClone(id, text);
      } finally {
        off();
      }
      // It is here now, whatever happens next
      patch(id, { link: { ...link, existing: path } });
    }
    patch(id, { busy: "preparing", progress: null, error: null });
    if (!(await askTrust(path))) return patch(id, { busy: null });
    const { base, setup } = await api.githubStart(path, text, item?.head ?? null);
    const store = useStore.getState();
    // The draft may have been closed or started meanwhile; the clone stays
    if (!store.drafts[id] || store.drafts[id].busy) return useGithubStarts.setState({ [id]: EMPTY });
    store.updateDraft(id, { repo: path, base, ...(base ? { worktree: true } : {}) });
    if (item) store.insertIntoComposer(id, itemPrompt(link, item));
    useGithubStarts.setState({ [id]: setup ? { ...EMPTY, suggest: { repo: path, command: setup } } : EMPTY });
  } catch (e) {
    patch(id, { busy: null, progress: null, error: stopped.has(id) ? null : String(e) });
  }
}

/** Clones the person stopped: that they ended is no error to show */
const stopped = new Set<string>();

export function cancelGithubClone(id: string) {
  stopped.add(id);
  void api.githubCancelClone(id);
}

export const dismissSetup = (id: string) => patch(id, { suggest: null, error: null });

/** Keep the suggested command as the repository's setup: it runs in each new worktree from now on */
export async function acceptSetup(id: string) {
  const { suggest } = of(id);
  if (!suggest) return;
  try {
    const settings = (await api.listRepos()).find((r) => r.path === suggest.repo)?.settings;
    await api.saveRepoSettings(suggest.repo, {
      ...(settings ?? { name: "", copy: [], allow: [], review: "", reviewer: "", checks: [] }),
      setup: suggest.command,
    });
    useGithubStarts.setState({ [id]: EMPTY });
  } catch (e) {
    patch(id, { error: String(e) });
  }
}
