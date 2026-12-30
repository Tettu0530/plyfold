// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLang } from "@/i18n";
import { api } from "@/lib/api";
import { prNews, seenOf } from "@/lib/prNews";
import type { GitInfo, PullRequest, SessionRecord } from "@/lib/types";
import { useGitStatus } from "./gitStatus";
import { LATEST, LATEST_PENDING, followLooks, nextWait, resetWatch, SOONEST, watchedSessions, watchRound } from "./prWatch";
import { useStore } from "./store";

const pr = (over: Partial<PullRequest> = {}): PullRequest => ({
  number: 7,
  url: "https://github.com/acme/shop/pull/7",
  title: "Cart",
  state: "OPEN",
  draft: false,
  review: null,
  checks: { passed: 0, failed: 0, pending: 2 },
  failing: [],
  head: "a",
  last_review: null,
  ...over,
});
const passed = { passed: 2, failed: 0, pending: 0 };
const failed = { passed: 1, failed: 1, pending: 0 };

describe("prNews", () => {
  const before = seenOf(pr());
  it("tells of checks that ended, once per result and commit", () => {
    expect(prNews(undefined, pr({ checks: failed }))).toEqual([]);
    expect(prNews(before, pr())).toEqual([]);
    expect(prNews(before, pr({ checks: passed }))).toEqual([{ about: "checks", passed: true }]);
    expect(prNews(before, pr({ checks: { passed: 0, failed: 1, pending: 1 } }))).toEqual([{ about: "checks", passed: false }]);
    const seen = seenOf(pr({ checks: failed }));
    expect(prNews(seen, pr({ checks: { passed: 0, failed: 2, pending: 0 } }))).toEqual([]);
    expect(prNews(seen, pr({ checks: failed, head: "b" }))).toEqual([{ about: "checks", passed: false }]);
  });

  it("tells of a newer review, and nothing of another PR or one that is done", () => {
    const last_review = { author: "bo", state: "APPROVED", at: "2026-01-02T00:00:00Z" };
    expect(prNews(before, pr({ last_review }))).toEqual([{ about: "review", author: "bo", state: "APPROVED" }]);
    expect(prNews(seenOf(pr({ last_review })), pr({ last_review }))).toEqual([]);
    expect(prNews(before, pr({ number: 8, checks: passed }))).toEqual([]);
    expect(prNews(before, pr({ state: "MERGED", checks: passed }))).toEqual([]);
  });
});

describe("nextWait", () => {
  it("backs off while nothing changes, less far while checks run", () => {
    expect(nextWait(LATEST, true, false)).toBe(SOONEST);
    expect(nextWait(SOONEST, false, false)).toBe(2 * SOONEST);
    expect(nextWait(LATEST - 1, false, false)).toBe(LATEST);
    expect(nextWait(LATEST, false, true)).toBe(LATEST_PENDING);
  });
});

describe("watching", () => {
  const info = { branch: "topic", upstream: "origin/topic", upstream_gone: null, remote_url: "git@github.com:acme/shop.git", changed: 0 } as GitInfo;
  const record = (id: string, over: Partial<SessionRecord> = {}) => ({ id, title: id, status: "idle", repo_path: "/repo", ...over }) as SessionRecord;
  let now = 0;
  let current: PullRequest | null;
  let stop: () => void;
  let asked: ReturnType<typeof vi.spyOn>;
  let gh: ReturnType<typeof vi.spyOn>;

  /** Go on to the next look, and past what counts as a fresh one */
  const round = async () => {
    const next = await watchRound(now);
    if (next !== null) now = Math.max(now, next);
    vi.setSystemTime(now);
    return next;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    now = Date.parse("2026-01-01T00:00:00Z");
    vi.setSystemTime(now);
    setLang("en");
    resetWatch();
    useGitStatus.setState({}, true);
    current = pr();
    const records = { open: record("open"), shut: record("shut") };
    useStore.setState({
      records,
      layout: { kind: "leaf", slot: 0 } as never,
      panes: ["git:open"],
      paneTabs: [["git:open"]] as never,
      viewTabs: [],
      prNotices: [],
    });
    vi.spyOn(api, "gitInfo").mockImplementation(async () => ({ ...info }));
    gh = vi.spyOn(api, "ghStatus").mockResolvedValue({ state: "ready" });
    asked = vi.spyOn(api, "pullRequest").mockImplementation(async () => current && { ...current });
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    stop = followLooks();
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("asks only about sessions with an open tab", async () => {
    expect(watchedSessions(useStore.getState())).toEqual(["open"]);
    await round();
    await round();
    expect(asked.mock.calls).toEqual([["open"]]);
  });

  it("lists the result once it changes, and stops when the PR is merged", async () => {
    await round();
    await round();
    expect(useStore.getState().prNotices).toEqual([]);
    current = pr({ checks: failed });
    await round();
    expect(useStore.getState().prNotices).toMatchObject([{ sessionId: "open", number: 7, news: { about: "checks", passed: false } }]);
    current = pr({ checks: passed });
    await round();
    // The newer result takes the place of the older
    expect(useStore.getState().prNotices).toMatchObject([{ news: { passed: true } }]);
    const [{ at }] = useStore.getState().prNotices;
    useStore.getState().markNotificationsRead([{ kind: "pr", sessionId: "open", about: "checks", at }]);
    expect(useStore.getState().prNotices).toEqual([]);

    current = pr({ state: "MERGED" });
    expect(await round()).toBeNull();
    const before = asked.mock.calls.length;
    now += 24 * 60 * SOONEST;
    vi.setSystemTime(now);
    expect(await watchRound(now)).toBeNull();
    expect(asked.mock.calls).toHaveLength(before);
  });

  it("waits longer each time nothing changes", async () => {
    current = pr({ checks: passed });
    await round();
    const waits: number[] = [];
    for (let n = 0; n < 7; n++) {
      const at = now;
      waits.push(((await round()) ?? 0) - at);
    }
    expect(waits).toEqual([1, 2, 4, 8, 15, 15, 15].map((n) => n * SOONEST));
  });

  it("asks GitHub nothing while gh is missing or signed out", async () => {
    for (const status of [{ state: "missing" }, { state: "signed_out", host: "github.com" }] as const) {
      gh.mockResolvedValue(status);
      for (let n = 0; n < 4; n++) await round();
    }
    expect(gh).toHaveBeenCalled();
    expect(asked).not.toHaveBeenCalled();
  });

  it("looks at an unpushed branch only when a PR was linked", async () => {
    vi.spyOn(api, "gitInfo").mockImplementation(async () => ({ ...info, upstream: null }));
    await round();
    await round();
    expect(asked).not.toHaveBeenCalled();
    useStore.setState({ records: { open: record("open", { linked_pr: "https://github.com/acme/shop/pull/7" }) } });
    await round();
    await round();
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
