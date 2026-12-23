// The Git pane offers to remove a merged session's worktree once. "Not now" is remembered per session here (a local
// convenience, so localStorage), and the removal stays in the pane's menu
const KEY = "plyfold.mergedOfferDismissed.v1";
/** Kept ids beyond this drop the oldest: deleted sessions never ask again anyway */
const LIMIT = 500;

function load(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function mergedOfferDismissed(id: string): boolean {
  return load().includes(id);
}

export function dismissMergedOffer(id: string) {
  const list = [...load().filter((x) => x !== id), id].slice(-LIMIT);
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    // Asked again next time the pane opens
  }
}
