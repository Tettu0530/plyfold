// Local web addresses printed by commands (dev servers and the like), for the preview pane

// Terminal colour codes (Vite and others colour their "Local:" line)
// eslint-disable-next-line no-control-regex -- matching the escape character is the point
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const LOCAL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?(?:\/[^\s"'`<>)\]]*)?/g;

const ARTIFACT_ID = /^art_[0-9a-z]{10,40}$/;
const ARTIFACT_REFERENCE = /^open-artifact:\/\/artifact\/art_[0-9a-z]{10,40}$/;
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
