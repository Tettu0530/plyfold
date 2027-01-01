// Making a new project: a folder with a git repository in it, then a session set to it. Asked in NewProjectDialog
import { create } from "zustand";

import { api } from "@/lib/api";
import { CHAT_GROUP } from "./sidebarOrder";
import { askTrust } from "./repoTrust";
import { useStore } from "./store";

/** Where the last project went, on this computer */
const PARENT_KEY = "plyfold.newProjectParent";

interface NewProjectState {
  open: boolean;
  /** The unsent session that gets the project; without one, a new session is opened */
  draft: string | null;
}

export const useNewProject = create<NewProjectState>(() => ({ open: false, draft: null }));

export const openNewProject = (draft: string | null = null) => useNewProject.setState({ open: true, draft });
export const closeNewProject = () => useNewProject.setState({ open: false, draft: null });

/** The folder new projects go in: the last one used, else the one clones go to */
export function projectParent(): string {
  try {
    const last = localStorage.getItem(PARENT_KEY);
    if (last) return last;
  } catch {
    // Not remembered, then
  }
  return useStore.getState().settings.clone_dir || "~/Plyfold";
}

/** A new session with the group's repository chosen (or as a conversation). Returns its id */
export function startIn(repo: string, pc?: string) {
  const store = useStore.getState();
  store.newDraft(undefined, undefined, true, pc ?? null);
  const { panes, focusedPane, drafts, updateDraft } = useStore.getState();
  const id = panes[focusedPane];
  if (!id || !drafts[id]) return null;
  updateDraft(id, repo === CHAT_GROUP ? { chat: true } : repo ? { repo, base: null } : {});
  return id;
}

/** Make the project and set a session to it. Rejects with why it could not be made */
export async function createProject(name: string, parent: string, draft: string | null) {
  const path = await api.createProject(name, parent);
  try {
    localStorage.setItem(PARENT_KEY, parent);
  } catch {
    // Only not remembered
  }
  closeNewProject();
  useStore.setState((s) => ({ gitFolders: { ...s.gitFolders, [path]: true } }));
  if (!(await askTrust(path))) return;
  const { drafts, updateDraft } = useStore.getState();
  let id = draft;
  if (id && drafts[id] && !drafts[id].busy) updateDraft(id, { repo: path, base: null });
  else id = startIn(path);
  // The cursor goes to its message box, once the dialog has let go of the focus
  if (id) setTimeout(() => useStore.getState().insertIntoComposer(id, ""));
}
