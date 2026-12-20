import { expect, it } from "vitest";

import { dropComposerDrafts, readComposerDraft, saveComposerDraft } from "./composerDrafts";

it("keeps an unsent input until it is emptied or its session goes", () => {
  saveComposerDraft("s1", { text: "half a thought" });
  saveComposerDraft("draft:1", { text: "a new task", recipients: [{ id: "s2", address: "@two" }] });
  expect(readComposerDraft("s1")?.text).toBe("half a thought");
  expect(readComposerDraft("draft:1")?.recipients).toEqual([{ id: "s2", address: "@two" }]);

  // Sending empties the input, which forgets it
  saveComposerDraft("s1", { text: "  ", recipients: [], attachments: [] });
  expect(readComposerDraft("s1")).toBeUndefined();

  // A started or closed draft, or a deleted session, takes its input with it
  dropComposerDrafts(["draft:1"]);
  expect(readComposerDraft("draft:1")).toBeUndefined();
});
