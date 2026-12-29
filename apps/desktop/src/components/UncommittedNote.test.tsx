// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { UncommittedNote, useUncommitted } from "./UncommittedNote";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Ask({ ids }: { ids: string[] }) {
  const { uncommitted, ready } = useUncommitted(ids);
  return (
    <>
      <UncommittedNote ids={ids} uncommitted={uncommitted} />
      <button disabled={!ready} />
    </>
  );
}

it("holds deleting back until git has answered, then says what is lost", async () => {
  let answer!: (list: [string, number | null][]) => void;
  const asked = vi.spyOn(api, "uncommittedFiles").mockImplementation(() => new Promise((done) => (answer = done)));
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = () => host.querySelector("button")!;

  await act(async () => root.render(<Ask ids={["a"]} />));
  expect(button().disabled).toBe(true);
  await act(async () => answer([["a", 3]]));
  expect(button().disabled).toBe(false);
  expect(host.textContent).toContain("3");

  // Everything committed: nothing to say
  await act(async () => root.render(<Ask ids={["b"]} />));
  await act(async () => answer([["b", 0]]));
  expect(host.textContent).toBe("");

  // A failure is said, and does not keep the worktree from being deleted
  asked.mockRejectedValue(new Error("no git"));
  await act(async () => root.render(<Ask ids={["c"]} />));
  expect(button().disabled).toBe(false);
  expect(host.textContent).not.toBe("");
  await act(async () => root.unmount());
});
