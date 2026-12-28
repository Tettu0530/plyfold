import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  githubLink: vi.fn(),
  githubItem: vi.fn(),
  githubClone: vi.fn(),
  githubCancelClone: vi.fn(),
  githubStart: vi.fn(),
  listRepos: vi.fn(),
  saveRepoSettings: vi.fn(),
}));
const trust = vi.hoisted(() => ({ askTrust: vi.fn() }));
vi.mock("@/lib/api", async (original) => ({ ...(await original<object>()), api, onGithubClone: () => Promise.resolve(() => {}) }));
vi.mock("@/state/repoTrust", () => trust);

import type { GithubLink } from "@/lib/types";
import {
  acceptSetup,
  cancelGithubClone,
  clearGithubLink,
  forgetGithubStart,
  isGithubLink,
  openGithub,
  pickGithub,
  readGithubLink,
  setGithubText,
  startFromGithub,
  useGithubStarts,
} from "./githubStart";
import { useStore } from "./store";

const LINK: GithubLink = {
  owner: "octo",
  repo: "hello",
  target: { kind: "issue", number: 7 },
  existing: null,
  dest: "/home/x/Plyfold/octo/hello",
  dest_label: "~/Plyfold/octo/hello",
};
const ITEM = { title: "It breaks", body: "Steps", url: "https://github.com/octo/hello/issues/7", head: null };
const draft = () => useStore.getState().drafts.d1;

beforeEach(() => {
  vi.clearAllMocks();
  useGithubStarts.setState({}, true);
  useStore.setState({ drafts: { d1: { repo: "/old", profile: "claude", worktree: false, choices: {} } as never }, composerInsert: null });
  api.githubLink.mockResolvedValue(LINK);
  api.githubItem.mockResolvedValue(ITEM);
  api.githubClone.mockResolvedValue(LINK.dest);
  api.githubStart.mockResolvedValue({ base: null, setup: null });
  trust.askTrust.mockResolvedValue(true);
});

describe("starting from a GitHub link", () => {
  it("tells links from folders", () => {
    expect(isGithubLink(" https://github.com/octo/hello/pull/3 ")).toBe(true);
    expect(isGithubLink("git@github.com:octo/hello.git")).toBe(true);
    expect(isGithubLink("~/github.com/octo/hello")).toBe(false);
    expect(isGithubLink("https://github.com/octo")).toBe(false);
  });

  it("clones, asks for trust, then sets the draft and fills the message box without sending", async () => {
    setGithubText("d1", ITEM.url);
    await readGithubLink("d1");
    await startFromGithub("d1");
    expect(api.githubClone).toHaveBeenCalledWith("d1", ITEM.url);
    expect(trust.askTrust).toHaveBeenCalledWith(LINK.dest);
    expect(draft()).toMatchObject({ repo: LINK.dest, base: null, worktree: false });
    expect(useStore.getState().composerInsert).toMatchObject({ scope: "d1", text: `It breaks\n\nSteps\n\n${ITEM.url}` });
  });

  it("goes back to the folder, but not under a running clone", async () => {
    setGithubText("d1", ITEM.url);
    clearGithubLink("d1");
    expect(useGithubStarts.getState().d1.text).toBe("");
    let done = (_: string) => {};
    api.githubClone.mockReturnValue(new Promise<string>((r) => (done = r)));
    setGithubText("d1", ITEM.url);
    await readGithubLink("d1");
    const started = startFromGithub("d1");
    clearGithubLink("d1");
    // Opening the picker again reads the link, which must not leave it reading
    await readGithubLink("d1");
    expect(useGithubStarts.getState().d1).toMatchObject({ text: ITEM.url, busy: "cloning", reading: false });
    await vi.waitFor(() => expect(api.githubClone).toHaveBeenCalled());
    done(LINK.dest);
    expect(await started).toBe(true);
    expect(useGithubStarts.getState().d1.text).toBe("");
  });

  it("starts at once with one picked from a list, keeping the start branch of the same repository", async () => {
    api.githubLink.mockResolvedValue({ ...LINK, existing: "/old" });
    useStore.setState({ drafts: { d1: { ...draft(), base: "origin/dev" } } });
    openGithub("d1", true);
    await pickGithub("d1", ITEM.url, true);
    expect(api.githubLink).toHaveBeenCalledWith(ITEM.url, "/old");
    expect(api.githubClone).not.toHaveBeenCalled();
    expect(draft()).toMatchObject({ repo: "/old", base: "origin/dev" });
    expect(useGithubStarts.getState().d1.open).toBe(false);
  });

  it("asks before it clones one picked from a list", async () => {
    openGithub("d1", true);
    await pickGithub("d1", ITEM.url, true);
    expect(api.githubClone).not.toHaveBeenCalled();
    expect(useGithubStarts.getState().d1).toMatchObject({ open: true, text: ITEM.url, link: LINK, reading: false });
    openGithub("d1", false);
    expect(useGithubStarts.getState().d1).toMatchObject({ open: false, text: "" });
  });

  it("uses the clone that is here, and starts a branch in a worktree", async () => {
    api.githubLink.mockResolvedValue({ ...LINK, target: { kind: "branch", path: "feat" }, existing: "/code/hello" });
    api.githubStart.mockResolvedValue({ base: "origin/feat", setup: null });
    setGithubText("d1", "https://github.com/octo/hello/tree/feat");
    await readGithubLink("d1");
    await startFromGithub("d1");
    expect(api.githubClone).not.toHaveBeenCalled();
    expect(api.githubItem).not.toHaveBeenCalled();
    expect(draft()).toMatchObject({ repo: "/code/hello", base: "origin/feat", worktree: true });
  });

  it("leaves the draft as it was when the repository is not trusted", async () => {
    trust.askTrust.mockResolvedValue(false);
    setGithubText("d1", ITEM.url);
    await readGithubLink("d1");
    await startFromGithub("d1");
    expect(api.githubStart).not.toHaveBeenCalled();
    expect(draft().repo).toBe("/old");
  });

  it("can still use a repository whose issue cannot be read", async () => {
    api.githubItem.mockRejectedValue("offline");
    setGithubText("d1", ITEM.url);
    await readGithubLink("d1");
    expect(useGithubStarts.getState().d1).toMatchObject({ itemError: "offline", link: LINK, reading: false });
    await startFromGithub("d1");
    expect(draft().repo).toBe(LINK.dest);
    expect(useStore.getState().composerInsert).toBeNull();
  });

  it("shows no error for a clone the person stopped, and one for a clone that failed", async () => {
    setGithubText("d1", ITEM.url);
    await readGithubLink("d1");
    api.githubClone.mockRejectedValueOnce("no access");
    await startFromGithub("d1");
    expect(useGithubStarts.getState().d1).toMatchObject({ busy: null, error: "no access" });
    api.githubClone.mockImplementationOnce(() => {
      cancelGithubClone("d1");
      return Promise.reject("cancelled");
    });
    await startFromGithub("d1");
    expect(useGithubStarts.getState().d1).toMatchObject({ busy: null, error: null });
  });

  it("saves the setup command only when the person agrees", async () => {
    api.githubStart.mockResolvedValue({ base: null, setup: "npm ci" });
    api.listRepos.mockResolvedValue([]);
    setGithubText("d1", ITEM.url);
    await readGithubLink("d1");
    await startFromGithub("d1");
    expect(useGithubStarts.getState().d1.suggest).toEqual({ repo: LINK.dest, command: "npm ci" });
    expect(api.saveRepoSettings).not.toHaveBeenCalled();
    await acceptSetup("d1");
    expect(api.saveRepoSettings).toHaveBeenCalledWith(LINK.dest, expect.objectContaining({ setup: "npm ci" }));
  });

  it("releases draft state when forgetGithubStart is called", () => {
    setGithubText("d1", ITEM.url);
    expect("d1" in useGithubStarts.getState()).toBe(true);
    forgetGithubStart("d1");
    expect("d1" in useGithubStarts.getState()).toBe(false);
  });
});
