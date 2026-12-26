// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { t } from "@/i18n";
import { api } from "@/lib/api";
import { FileView } from "./FilesPane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,3 +1,3 @@
 one
-two
+TWO
 three
`;

it("shows a changed file's patch, and picks a range of lines on one side", async () => {
  vi.spyOn(api, "filePatch").mockResolvedValueOnce(patch).mockResolvedValueOnce("");
  const host = document.createElement("div");
  const root = createRoot(host);
  const show = (rel: string) => <FileView key={rel} path={`/r/${rel}`} base="/r" sessionId="s1" change={{ root: "/r", rel, state: "modified" }} />;
  await act(async () => root.render(show("a.ts")));
  expect(api.filePatch).toHaveBeenCalledWith("/r", "a.ts");
  expect(host.textContent).toContain("TWO");
  const line = (number: number) => host.querySelector<HTMLButtonElement>(`button[aria-label="${t("diff.commentSelectNewLine", { number })}"]`)!;
  act(() => line(1).click());
  act(() => line(2).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
  expect([1, 2, 3].map((n) => line(n).getAttribute("aria-pressed"))).toEqual(["true", "true", "false"]);
  await act(async () => root.render(show("b.ts")));
  expect(host.textContent).toContain(t("pane.fileNoChange"));
  act(() => root.unmount());
});
