// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLang } from "@/i18n";
import { api } from "@/lib/api";
import type { SessionRecord } from "@/lib/types";
import { useStore } from "@/state/store";
import { newView } from "@/state/store/sessions";
import { emptyTranscript } from "@/state/transcript";
import { Transcript } from "./Transcript";
import { useReading } from "./ReadingMessages";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let fail: (e: unknown) => void;
let reads = 0;

function Conversation() {
  const reading = useReading("s1");
  return <Transcript items={[]} info={null} streaming={false} reading={reading} />;
}
const text = () => document.body.textContent ?? "";

beforeEach(async () => {
  vi.useFakeTimers();
  setLang("en");
  reads = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  // The log stays on its way until the test lets it fail
  const slow = () => {
    reads++;
    return new Promise<never>((_, reject) => (fail = reject));
  };
  vi.spyOn(api, "transcriptPages").mockResolvedValue(null as never);
  vi.spyOn(api, "sessionHistory").mockImplementation(slow as never);
  useStore.setState({ sessions: { s1: newView({ id: "s1", profile: "p", status: "idle" } as SessionRecord) } });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Conversation />));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  useStore.setState({ sessions: {} });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("says that messages are loading, never that there are none", async () => {
  expect(text()).not.toContain("No messages");
  await act(async () => vi.advanceTimersByTime(300));
  expect(text()).toContain("Loading messages");
  await act(async () => useStore.setState((s) => ({ sessions: { s1: { ...s.sessions.s1, transcript: emptyTranscript(), historyLoaded: true } } })));
  expect(text()).toContain("No messages");
  expect(text()).not.toContain("Loading messages");
});

it("offers to read again after a failure, and does not try on its own", async () => {
  await act(async () => vi.advanceTimersByTime(300));
  await act(async () => fail("the computer is gone"));
  expect(text()).toContain("could not be loaded");
  expect(reads).toBe(1);
  await act(async () => document.querySelector<HTMLButtonElement>("[role=status] button")!.click());
  expect(reads).toBe(2);
  expect(text()).toContain("Loading messages");
});
