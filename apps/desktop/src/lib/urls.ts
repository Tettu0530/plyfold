// Local web addresses printed by commands (dev servers and the like), for the preview pane

import { besides } from "./computerMark";

// Terminal colour codes (Vite and others colour their "Local:" line)
// eslint-disable-next-line no-control-regex -- matching the escape character is the point
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const LOCAL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?(?:\/[^\s"'`<>)\]]*)?/g;

const ARTIFACT_ID = /^art_[0-9a-z]{10,40}$/;
// Conversations from before Open Artifact was renamed hold the old scheme
const ARTIFACT_REFERENCE = /^open-artifacts?:\/\/artifact\/art_[0-9a-z]{10,40}$/;
const ARTIFACT_VIEW = /^\/a\/(art_[0-9a-z]{10,40})\/?$/;

export function isArtifactId(id: string | undefined): id is string {
  return !!id && ARTIFACT_ID.test(id);
}

/** A stable Open Artifact reference, or the address of its local editor. */
export function openArtifactLink(href: string | undefined): "reference" | "view" | null {
  if (!href) return null;
  if (ARTIFACT_REFERENCE.test(href)) return "reference";
  if (!href.startsWith("http://")) return null;
  try {
    const url = new URL(href);
    if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.port && !url.username && !url.password && ARTIFACT_VIEW.test(url.pathname))
      return "view";
  } catch {
    return null;
  }
  return null;
}

/** Hosted Claude artifacts open in the browser pane with the user's Claude sign-in. */
export function isClaudeArtifactLink(href: string): boolean {
  try {
    const url = new URL(href);
    return (
      url.origin === "https://claude.ai" &&
      !url.username &&
      !url.password &&
      /^\/(?:code\/artifact|public\/artifacts|artifacts)\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\/?$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/** Extract the artifact id from a local Open Artifact editor URL (`/a/art_...`). */
export function artifactIdOfUrl(href: string | undefined): string | null {
  if (openArtifactLink(href) !== "view" || !href) return null;
  try {
    const match = ARTIFACT_VIEW.exec(new URL(href).pathname);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** Root library URL (`http://<host>:<port>/`) for any local Open Artifact URL. */
export function artifactLibraryUrl(href: string | undefined): string | null {
  if (!href || !href.startsWith("http://")) return null;
  try {
    const url = new URL(href);
    if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.port && !url.username && !url.password) {
      return `${url.origin}/`;
    }
  } catch {
    return null;
  }
  return null;
}

/** localhost URLs in the text, in order of appearance, without duplicates. 0.0.0.0 becomes localhost */
export function localUrls(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.replace(ANSI, "").matchAll(LOCAL)) {
    const url = m[0].replace("//0.0.0.0", "//localhost").replace(/[.,;:]+$/, "");
    if (!seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

/** A host that is this machine: dev servers are plain http */
const isLocalHost = (host: string) =>
  /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|.*\.localhost)(:\d+)?$/i.test(host) || /^(10|192\.168)\.\d+\.\d+(\.\d+)?(:\d+)?$/.test(host);

/** What the user typed in the address field, as a URL: adds a scheme when none is given (http for this machine, https for the rest) */
export function normalizeUrl(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  const host = s.replace(/[/?#].*$/, "");
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `${isLocalHost(host) ? "http" : "https"}://${s}`;
  try {
    const u = new URL(withScheme);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

interface FileLinkTarget {
  path: string;
  /** 1-based starting line number from `#L10` / `#L10-L20` */
  line?: number;
  /** 1-based inclusive ending line number from `#L10-L20` / `#L10-20` */
  endLine?: number;
}

const LINE_HASH = /^#?L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;

function parseLineHash(hash: string): { line?: number; endLine?: number } {
  const m = LINE_HASH.exec(hash);
  if (!m) return {};
  const a = Number(m[1]);
  if (!Number.isSafeInteger(a) || a < 1) return {};
  if (!m[2]) return { line: a };
  const b = Number(m[2]);
  if (!Number.isSafeInteger(b) || b < 1) return { line: a };
  const [line, endLine] = a <= b ? [a, b] : [b, a];
  return endLine > line ? { line, endLine } : { line };
}

function decodePath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 0x20) return true;
  return false;
}

/** Whether a path names another computer's share (`\\host\share`, however its slashes are written): on Windows, only
 * looking at one signs in to that computer */
export function isSharePath(path: string): boolean {
  return /^[\\/]{2}/.test(path);
}

/** Parse a local `file://` link (including optional `#L10` / `#L10-L20` line anchors) into a filesystem path. */
export function parseFileLink(href: string | undefined, base?: string | null): FileLinkTarget | null {
  if (!href || !/^file:/i.test(href)) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "file:") return null;
  if (url.hostname && url.hostname.toLowerCase() !== "localhost") return null;
  let path = decodePath(url.pathname);
  // file:///C:/x → /C:/x
  if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
  if (!path || hasControlChar(path) || isSharePath(path)) return null;
  // Named in a session on another computer: a file over there
  return { path: besides(base, path), ...parseLineHash(url.hash) };
}

/** Resolve a relative link (e.g. `./guide.md#L12`) from a Markdown file's parent directory. */
export function resolveRelativeFileLink(base: string, href: string | undefined): FileLinkTarget | null {
  if (!href || !base) return null;
  if (href.startsWith("#") || href.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(href)) return null;
  const hashAt = href.indexOf("#");
  const hash = hashAt >= 0 ? href.slice(hashAt) : "";
  const withoutHash = hashAt >= 0 ? href.slice(0, hashAt) : href;
  const queryAt = withoutHash.indexOf("?");
  const rawRel = decodePath(queryAt >= 0 ? withoutHash.slice(0, queryAt) : withoutHash);
  if (!rawRel || hasControlChar(rawRel) || (rawRel.startsWith("/") && isSharePath(rawRel))) return null;
  if (rawRel.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawRel)) return { path: besides(base, rawRel), ...parseLineHash(hash) };

  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  const normalizedBase = base.replace(/[\\/]+$/, "");
  const winDrive = /^[A-Za-z]:/.exec(normalizedBase)?.[0] ?? "";
  const isPosixRoot = !winDrive && normalizedBase.startsWith("/");
  const baseBody = winDrive ? normalizedBase.slice(winDrive.length).replace(/^[\\/]+/, "") : normalizedBase.replace(/^\/+/, "");
  const stack = baseBody ? baseBody.split(/[\\/]+/) : [];
  for (const part of rawRel.split(/[\\/]+/)) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(part);
    }
  }
  const prefix = winDrive ? `${winDrive}${sep}` : isPosixRoot ? "/" : "";
  const path = prefix + stack.join(sep);
  if (!path) return null;
  return { path, ...parseLineHash(hash) };
}

/** Basename of a POSIX or Windows path. */
export function fileNameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** Parent directory of a POSIX or Windows path, or undefined if there is no separator. */
export function parentDirOf(path: string): string | undefined {
  const trimmed = path.replace(/[\\/]+$/, "");
  const sep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (sep < 0) return undefined;
  if (sep === 0) return "/";
  const dir = trimmed.slice(0, sep);
  if (/^[A-Za-z]:$/.test(dir)) return `${dir}${trimmed[sep]}`;
  return dir;
}
