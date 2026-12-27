// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Asked only in the app
vi.hoisted(() => {
  (window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {};
});

import { t } from "@/i18n";
import { api } from "@/lib/api";
import type { UntrustedRepo } from "@/lib/types";
import { askTrust, useRepoTrust } from "@/state/repoTrust";
import { useStore } from "@/state/store";
import { plainLine, TrustDialog } from "./TrustDialog";

const repo: UntrustedRepo = {
  path: "/code/app",
  programs: [
    { kind: "setting", key: "filter.x.clean", value: `<b>run</b> ${"a".repeat(500)}` },
    { kind: "hook", name: "post-checkout" },
  ],
  unreadable: false,
};

let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<TrustDialog />));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  useRepoTrust.setState({ questions: [], busy: false, error: null });
  vi.restoreAllMocks();
});

const dialog = () => document.querySelector('[role="dialog"]');
const press = (label: string) =>
  act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
const ask = async (folder: string) => {
  let answer!: Promise<boolean>;
  await act(async () => {
    answer = askTrust(folder);
    await Promise.resolve();
  });
  return answer.then.bind(answer) as Promise<boolean>["then"];
};

it("shows what the repository would run as plain text, shortened, and trusts it when asked to", async () => {
  vi.spyOn(api, "untrustedRepo").mockResolvedValue(repo);
  const trust = vi.spyOn(api, "trustRepo").mockResolvedValue(undefined);
  const first = await ask("/code/app/src");
  // Asked again meanwhile, it is the same question
  const second = await ask("/code/app");
  const text = dialog()!.textContent!;
  expect(text).toContain("/code/app");
  expect(text).toContain(t("draft.trustBody", { computer: t("draft.trustHere") }));
  expect(text).toContain("filter.x.clean");
  expect(text).toContain("<b>run</b>");
  expect(text).not.toContain("a".repeat(200));
  expect(text).toContain("post-checkout");
  await press(t("draft.trust"));
  expect(await new Promise((done) => first(done))).toBe(true);
  expect(await new Promise((done) => second(done))).toBe(true);
  expect(trust.mock.calls).toEqual([["/code/app/src"]]);
  expect(dialog()).toBeNull();
});

it("asks nothing about a repository that can be used", async () => {
  vi.spyOn(api, "untrustedRepo").mockResolvedValue(null);
  const answer = await ask("/code/app");
  expect(await new Promise((done) => answer(done))).toBe(true);
  expect(dialog()).toBeNull();
});

it("says so when the settings cannot be read, and stays open with the reason when trusting fails", async () => {
  vi.spyOn(api, "untrustedRepo").mockResolvedValue({ ...repo, programs: [], unreadable: true });
  vi.spyOn(api, "trustRepo").mockRejectedValue("disk full");
  await ask("/code/app");
  expect(dialog()!.textContent).toContain(t("draft.trustUnreadable", { computer: t("draft.trustHere") }));
  await press(t("draft.trust"));
  expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe("disk full");
});

it("starts nothing in a repository the person did not trust, and keeps the draft", async () => {
  vi.spyOn(api, "untrustedRepo").mockResolvedValue(repo);
  const start = vi.spyOn(api, "startSession");
  const trust = vi.spyOn(api, "trustRepo");
  const draft = { profile: "mock", repo: "/code/other", worktree: false, chat: false, choices: {}, busy: false, error: null };
  useStore.setState({ drafts: { "draft:1": draft } });
  let started!: Promise<string | null>;
  await act(async () => {
    started = useStore.getState().startDraft("draft:1", "Hello");
    await Promise.resolve();
  });
  await press(t("common.cancel"));
  expect(await started).toBeNull();
  expect(start).not.toHaveBeenCalled();
  expect(trust).not.toHaveBeenCalled();
  expect(useStore.getState().drafts["draft:1"]).toMatchObject({ repo: "/code/other", busy: false, error: null });
});

it("shows a value without characters that hide or reorder it", () => {
  expect(plainLine("a\n\u202eb\u200bc")).toBe("a b c");
});
