// @vitest-environment happy-dom
import { expect, it } from "vitest";

import { computerOf, markFor } from "@/lib/computerMark";
import type { LinkedComputer, ProfileSummary } from "@/lib/types";
import { computerForNew, showComputer } from "./shownComputer";
import { useStore } from "./store";
import { useLinks } from "./store/links";

const PC = "00112233445566aa";
const profile = (name: string) => ({ name, agent: "codex", label: "" }) as ProfileSummary;

it("starts new sessions on the computer shown while it answers, each computer with an unsent one of its own", () => {
  localStorage.clear();
  useStore.setState({ profiles: [profile("work")], drafts: {} });
  useLinks.setState({
    computers: [{ id: PC, name: "Mini", address: "", device: "d", pending: false } as LinkedComputer],
    connected: { [PC]: true },
    profiles: { [PC]: [profile(markFor(PC, "work"))] },
  });
  const on = () => Object.values(useStore.getState().drafts).map((d) => computerOf(d.profile));

  useStore.getState().newDraft();
  expect(on()).toEqual([null]);
  showComputer(PC);
  useStore.getState().newDraft();
  expect(on()).toEqual([null, PC]);
  // The one already open there is brought forward
  useStore.getState().newDraft();
  expect(on()).toHaveLength(2);

  useLinks.setState({ connected: {} });
  expect(computerForNew()).toBeNull();
  useLinks.setState({ connected: { [PC]: true }, computers: [] });
  expect(computerForNew()).toBeNull();
});
