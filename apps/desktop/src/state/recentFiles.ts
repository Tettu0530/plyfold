// Files opened lately (in a session's file explorer or from a file link), newest first, for the jump palette

export interface RecentFile {
  /** Absolute path */
  path: string;
  /** The session whose files it was opened from (null: a file link) */
  session: string | null;
  at: number;
}

export const RECENT_FILES_KEY = "plyfold.recentFiles";
export const MAX_RECENT_FILES = 30;

/** Put a file first; the same path opened again moves up instead of repeating */
export function addRecentFile(list: readonly RecentFile[], file: RecentFile, max = MAX_RECENT_FILES): RecentFile[] {
  return [file, ...list.filter((f) => f.path !== file.path)].slice(0, max);
}

/** A path inside a folder, with "/" between (the explorer gives paths relative to the folder) */
export function joinPath(base: string, rel: string): string {
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base.replace(/[\\/]+$/, "")}${sep}${rel.replace(/^[\\/]+/, "")}`;
}

/** Read the saved list; anything malformed is dropped */
export function parseRecentFiles(raw: unknown): RecentFile[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (f): f is RecentFile =>
        !!f &&
        typeof f === "object" &&
        typeof (f as RecentFile).path === "string" &&
        ((f as RecentFile).session === null || typeof (f as RecentFile).session === "string") &&
        typeof (f as RecentFile).at === "number",
    )
    .slice(0, MAX_RECENT_FILES);
}
