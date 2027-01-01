// The folder typed after /cd, as the computer the session is on takes it
import { plainOf } from "./computerMark";

const DRIVE = /^[A-Za-z]:(?=[\\/]|$)/;
const isWindows = (path: string) => DRIVE.test(path) || path.startsWith("\\\\");
/** A full path, or one from the home folder; the rest is relative to the session's folder */
const isFull = (path: string) => path.startsWith("/") || /^~(?=[\\/]|$)/.test(path) || isWindows(path);

/** Quotes around a path, and the backslashes a terminal puts before spaces and the like, come along when a path is pasted */
function unquoted(typed: string, windows: boolean): string {
  const text = typed.trim();
  const inner = /^(["'])(.*)\1$/s.exec(text)?.[2];
  if (inner !== undefined) return inner;
  return windows || isWindows(text) ? text : text.replace(/\\([^A-Za-z0-9])/g, "$1");
}

/**
 * The path meant by what was typed, from the session's folder `root` unless it is a full one. Without the mark of a
 * linked computer: whoever passes it on names the session or folder it goes with
 */
export function cdPath(typed: string, root: string | null | undefined): string {
  // Windows takes neither "/" nor ".." after this prefix
  const base = plainOf(root || "~").replace(/^\\\\\?\\(?=[A-Za-z]:)/, "");
  const path = unquoted(typed, isWindows(base));
  if (isFull(path)) return path;
  return `${base.replace(/[\\/]+$/, "")}/${path}`;
}

/** The same for the folder to move to: nothing typed is the home folder, and a slash at the end is dropped */
export function cdTarget(typed: string, root: string | null | undefined): string {
  const path = typed.trim() ? cdPath(typed, root) : "~";
  const bare = path.replace(/[\\/]+$/, "");
  if (!bare) return "/";
  // "C:" alone is the folder last used on that drive, not its top
  return /^[A-Za-z]:$/.test(bare) ? `${bare}\\` : bare;
}
