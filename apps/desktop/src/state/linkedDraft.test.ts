// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { markFor } from "@/lib/computerMark";
import type { ProfileSummary, SessionRecord } from "@/lib/types";
import { useStore } from "./store";
import { useLinks } from "./store/links";

const PC = "00112233445566aa";
const on = (value: string) => markFor(PC, value);
const profile = (name: string, agent: string) => ({ name, agent, label: "" }) as ProfileSummary;

it("starts a session on a linked computer with that computer's folder and profile, and remembers them for it alone", async () => {
  localStorage.clear();
  const record = { id: on("s9"), title: "t", profile: on("work"), agent: "codex", repo_path: on("/code/app"), status: "idle", updated_at: 1 } as SessionRecord;
  useLinks.setState({ profiles: { [PC]: [profile(on("codex"), "codex"), profile(on("work"), "codex")] } });
  useStore.setState({ profiles: [profile("claude", "claude")], records: { [record.id]: record }, gitFolders: { [on("/code/app")]: true } });
  const start = vi.spyOn(api, "startSession").mockResolvedValue({ ...record, id: on("s10") });
  vi.spyOn(api, "sessionInfo").mockResolvedValue({ config: [], modes: [] } as never);
  const get = useStore.getState;

  get().newDraft();
  const id = Object.keys(get().drafts)[0];
  expect(get().drafts[id]).toMatchObject({ profile: "claude", repo: "~/projects" });
  // The folder last worked in there, and a profile with a name of its own
  get().moveDraft(id, PC);
  expect(get().drafts[id]).toMatchObject({ profile: on("work"), repo: on("/code/app"), choices: {} });
  get().updateDraft(id, { profile: on("codex") });

  expect(await get().startDraft(id, "")).toBe(on("s10"));
  expect(start.mock.calls[0][0]).toMatchObject({ profile: on("codex"), repo: on("/code/app") });

  get().newDraft(undefined, undefined, true);
  get().newDraft(undefined, undefined, true, PC);
  const [here, there] = Object.values(get().drafts);
  expect(here).toMatchObject({ profile: "claude", repo: "~/projects" });
  expect(there).toMatchObject({ profile: on("codex"), repo: on("/code/app") });
});
