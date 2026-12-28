// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import type { EventRecord } from "@/lib/types";
import { keepLog, mergeLog, readLast, type Log } from "./feed";

const event = (id: number): EventRecord => ({ id, session_id: "s", ts: 0, kind: "note", payload: String(id) });
const ids = (events: EventRecord[]) => events.map((e) => e.id);

describe("the phone's copy of a conversation", () => {
  const first = mergeLog(undefined, { session: "s", reset: true, cut: true, events: [event(1), event(2)], upto: 2 });

  it("adds what follows", () => {
    const next = mergeLog(first, { session: "s", reset: false, events: [event(3)], upto: 4 });
    expect(ids(next.events)).toEqual([1, 2, 3]);
    expect(next).toMatchObject({ upto: 4, cut: true });
  });

  it("does not show an event twice", () => {
    expect(mergeLog(first, { session: "s", reset: false, events: [event(2)], upto: 2 })).toBe(first);
    expect(ids(mergeLog(first, { session: "s", reset: false, events: [event(2), event(3)], upto: 3 }).events)).toEqual([1, 2, 3]);
  });

  it("starts over when the computer says so", () => {
    expect(ids(mergeLog(first, { session: "s", reset: true, events: [event(9)], upto: 9 }).events)).toEqual([9]);
  });

  it("evicts oldest inactive session logs above the LRU limit", () => {
    let logs: Record<string, Log> = {};
    let evictedAll: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const res = keepLog(logs, { session: `s${i}`, reset: true, events: [event(i)], upto: i }, "s1", 4);
      logs = res.logs;
      evictedAll = [...evictedAll, ...res.evicted];
    }
    expect(Object.keys(logs)).toEqual(["s1", "s6", "s7", "s8"]);
    expect(evictedAll).toEqual(["s2", "s3", "s4", "s5"]);
  });
});

describe("the list kept from the last time", () => {
  it("does not say what a session is doing now", () => {
    const sessions = [{ id: "a", title: "Fix the tests", status: "working" }];
    localStorage.setItem("plyfold.remote.last", JSON.stringify({ name: "mac", access: "operate", version: "0.33.0", sessions }));
    expect(readLast("")).toMatchObject({ name: "mac", sessions: [{ id: "a", status: "suspended" }] });
  });

  it("is nothing when it cannot be read", () => {
    localStorage.setItem("plyfold.remote.last.box", "{");
    expect(readLast("box")).toBeNull();
    expect(readLast("other")).toBeNull();
  });
});
