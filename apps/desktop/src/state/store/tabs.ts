// Which tabs are open and shown, and what changes with them

import { type LayoutNode, leaves } from "../layout";
import type { State } from "./types";
import { type PaneTabs, replaceTab, tabsAt } from "../paneTabs";
import { replaceInViews } from "../viewTabs";
import { isArtifact, isDraft, isFile, isPreview } from "../paneIds";
import { dropComposerDrafts } from "../composerDrafts";
import { forgetGithubStart } from "../githubStart";

/**
 * Where the focus goes when a pane closes: it stays where it was, unless it was on the closed pane. Then it goes to the
 * neighbour that is left, the one before it in the layout (which takes its room), else the one after
 */
export function focusAfterClose(before: LayoutNode, after: LayoutNode, closed: number, focused: number): number {
  const shown = leaves(after);
  if (focused !== closed && shown.includes(focused)) return focused;
  const order = leaves(before);
  const at = order.indexOf(closed);
  return [...order.slice(0, Math.max(at, 0)).reverse(), ...order.slice(at + 1)].find((i) => shown.includes(i)) ?? shown[0];
}

/** Put a tab in another's place, in whichever view that is */
export const swapTab = (s: State, from: string, to: string) => ({ ...replaceTab(s, from, to), viewTabs: replaceInViews(s.viewTabs, from, to) });

export function withoutTabResources(s: State, ids: readonly string[]) {
  const drafts = { ...s.drafts };
  const previews = { ...s.previews };
  const artifacts = { ...s.artifacts };
  const filePages = { ...s.filePages };
  for (const id of ids) {
    if (isDraft(id)) {
      delete drafts[id];
      dropComposerDrafts([id]);
      forgetGithubStart(id);
    }
    if (isPreview(id)) delete previews[id];
    if (isArtifact(id)) delete artifacts[id];
    if (isFile(id)) delete filePages[id];
  }
  return { drafts, previews, artifacts, filePages };
}

export function markTabRead(s: State, id: string) {
  const notification = s.unread[id];
  if (notification) s.markNotificationsRead([{ kind: "turn", sessionId: id, at: notification.at }]);
}

/** Tabs can be open in the background. Only selected tabs are visible on screen. */
export const openTabs = (s: PaneTabs & { layout: LayoutNode }) => leaves(s.layout).flatMap((slot) => tabsAt(s, slot));
export const leavesShowing = (s: { panes: (string | null)[]; layout: LayoutNode }, id: string) => leaves(s.layout).some((i) => s.panes[i] === id);
export const visibleSessions = (s: { panes: (string | null)[]; layout: LayoutNode }) => leaves(s.layout).map((i) => s.panes[i]);
