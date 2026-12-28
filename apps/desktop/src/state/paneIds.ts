// Pane ids. A pane's tab is a plain string, so what it shows is encoded in a prefix ("git:<session id>",
// "files:<session id>", ...); a tab without one of these prefixes is a session. The layout is saved as these strings.

/** A session not started yet, shown empty in a pane */
export const isDraft = (id: string | null | undefined): id is string => !!id && id.startsWith("draft:");
/** A pane showing a web page (a dev server the agent started, or any URL) */
export const isPreview = (id: string | null | undefined): id is string => !!id && id.startsWith("preview:");
/** A dedicated pane for Open Artifact (separate from the general web browser pane) */
export const isArtifact = (id: string | null | undefined): id is string => !!id && id.startsWith("artifact:");
export const ARTIFACT_LIBRARY_PANE = "artifact:library";

/** A pane showing a session's Git and changes ("git:<session id>") */
export const isGit = (id: string | null | undefined): id is string => !!id && id.startsWith("git:");
export const gitSessionOf = (id: string) => id.slice("git:".length);
export const gitPaneOf = (sessionId: string) => `git:${sessionId}`;
export const diffPaneOf = (id: string, scope: "working" | "session" = "working") => `diff:${scope}:${id}`;
/** A pane showing what one turn changed ("diff:turn:<before>.<after>:<session id>") */
export const turnDiffPaneOf = (id: string, before: string, after: string) => `diff:turn:${before}.${after}:${id}`;
export const turnOfDiff = (pane: string): { before: string; after: string } | null => {
  const m = /^diff:turn:([0-9a-f]+)\.([0-9a-f]+):/.exec(pane);
  return m ? { before: m[1], after: m[2] } : null;
};
export const isDiff = (id: string | null | undefined): id is string => !!id && id.startsWith("diff:");
/** The session a diff pane belongs to: the last part, after the scope and, for a turn, its commits */
export const diffSessionOf = (id: string) => id.slice(id.lastIndexOf(":") + 1);
export const isSessionDiff = (id: string) => id.startsWith("diff:session:");

/** A pane comparing the sessions started together from one prompt ("compare:<run group>") */
export const isCompare = (id: string | null | undefined): id is string => !!id && id.startsWith("compare:");
export const compareGroupOf = (id: string) => id.slice("compare:".length);
export const comparePaneOf = (group: string) => `compare:${group}`;
export const COMPARISON_HISTORY_PANE = comparePaneOf("history");
/** At most this many sessions run side by side from one prompt */
export const COMPARE_MAX = 4;

/** A pane listing the files a session read or edited, with the picked one's contents ("files:<session id>") */
export const isFiles = (id: string | null | undefined): id is string => !!id && id.startsWith("files:");
export const filesSessionOf = (id: string) => id.slice("files:".length);
export const filesPaneOf = (sessionId: string) => `files:${sessionId}`;

/** A pane viewing a single local file opened from a `file://` link ("file:<path>") */
export const isFile = (id: string | null | undefined): id is string => !!id && id.startsWith("file:");
export const filePathOf = (id: string) => id.slice("file:".length);
export const filePaneOf = (path: string) => `file:${path}`;

export const isTerminal = (id: string | null | undefined): id is string => !!id && id.startsWith("terminal:");
/** The terminal that is in no session's folder: it opens in the home folder (the id after "terminal:") */
export const HOME_TERMINAL = "~";
/** One shell is one tab: `terminal:<session>#<n>` (n counts the shells of that session that are open) */
export const terminalPaneOf = (sessionId: string, n = 1) => `terminal:${sessionId}#${n}`;
export const terminalSessionOf = (id: string) => id.slice("terminal:".length).replace(/#\d+$/, "");
export const terminalNumberOf = (id: string) => Number(/#(\d+)$/.exec(id)?.[1] ?? 1);

/** A read-only pane peeking at a child subagent ("subagent:<parent session id>:<subagent session id>") */
export const isSubagent = (id: string | null | undefined): id is string => !!id && id.startsWith("subagent:");
export const subagentPaneOf = (parentId: string, subagentId: string) => `subagent:${parentId}:${subagentId}`;
export function subagentTargetOf(id: string): { parentId: string; subagentId: string } | null {
  if (!isSubagent(id)) return null;
  const rest = id.slice("subagent:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  return { parentId: rest.slice(0, sep), subagentId: rest.slice(sep + 1) };
}

/** An Ultra Workflow's own tab ("ultra:<asking session id>:<workflow id>"): the session is named so its record can be read */
export const isUltra = (id: string | null | undefined): id is string => !!id && id.startsWith("ultra:");
export const ultraPaneOf = (sessionId: string, workflowId: string) => `ultra:${sessionId}:${workflowId}`;
export function ultraTargetOf(id: string): { sessionId: string; workflowId: string } | null {
  const m = /^ultra:([^:]+):(.+)$/.exec(id);
  return m ? { sessionId: m[1], workflowId: m[2] } : null;
}
