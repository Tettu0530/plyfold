// Trusting a repository: one that brings programs for git to run is used only once the person agrees (plyfold-core
// trust.rs refuses it until then). Asked where a folder is chosen, and answered in TrustDialog
import { create } from "zustand";

import { api, inTauri } from "@/lib/api";
import { computerOf } from "@/lib/computerMark";
import type { UntrustedRepo } from "@/lib/types";

interface Question {
  /** The folder that was chosen, in the repository */
  folder: string;
  repo: UntrustedRepo;
  answered: Promise<boolean>;
  answer: (trusted: boolean) => void;
}

interface TrustState {
  /** The one shown is the first */
  questions: Question[];
  busy: boolean;
  error: string | null;
}

export const useRepoTrust = create<TrustState>(() => ({ questions: [], busy: false, error: null }));

/** Folders found usable in this run, so starting there again does not wait. The engine still refuses one that changed */
const usable = new Set<string>();

/** Whether this folder needs no question now */
export const mayUse = (folder: string) => !inTauri || usable.has(folder);

/** Whether this folder can be used, asking the person first when its repository is not trusted yet */
export async function askTrust(folder: string): Promise<boolean> {
  if (!inTauri) return true;
  let repo: UntrustedRepo | null;
  try {
    repo = await api.untrustedRepo(folder);
  } catch {
    // Not known here: what uses the folder says why it cannot
    return true;
  }
  if (!repo) {
    usable.add(folder);
    return true;
  }
  const path = repo.path;
  const asked = useRepoTrust.getState().questions.find((q) => q.repo.path === path && computerOf(q.folder) === computerOf(folder));
  if (asked) return asked.answered;
  let answer: (trusted: boolean) => void = () => {};
  const answered = new Promise<boolean>((resolve) => (answer = resolve));
  const question = { folder, repo, answered, answer };
  useRepoTrust.setState((s) => ({ questions: [...s.questions, question] }));
  return answered;
}

function close(question: Question, trusted: boolean) {
  useRepoTrust.setState((s) => ({ questions: s.questions.filter((q) => q !== question), busy: false, error: null }));
  question.answer(trusted);
}

/** Trust the repository shown */
export async function trustShown() {
  const { questions, busy } = useRepoTrust.getState();
  if (!questions[0] || busy) return;
  useRepoTrust.setState({ busy: true, error: null });
  try {
    await api.trustRepo(questions[0].folder);
    usable.add(questions[0].folder);
    close(questions[0], true);
  } catch (e) {
    useRepoTrust.setState({ busy: false, error: String(e) });
  }
}

/** Leave the repository shown as it is, not used */
export function declineShown() {
  const { questions, busy } = useRepoTrust.getState();
  if (questions[0] && !busy) close(questions[0], false);
}
