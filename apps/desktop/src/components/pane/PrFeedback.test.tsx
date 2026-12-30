// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLang } from "@/i18n";
import { api } from "@/lib/api";
import type { PrFeedback as Feedback, PrRemark, PullRequest } from "@/lib/types";
import { useStore } from "@/state/store";
import { PrFeedback } from "./PrFeedback";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pr: PullRequest = {
  number: 7,
  url: "https://github.com/acme/shop/pull/7",
  title: "Cart",
  state: "OPEN",
  draft: false,
  review: null,
  checks: { passed: 0, failed: 2, pending: 0 },
  failing: [
    { name: "CI / test", url: "https://github.com/acme/shop/actions/runs/5/job/61", job: 61 },
    { name: "deploy", url: "https://ci.example.com/1", job: null },
  ],
  head: "a",
};
const said = (id: string, text: string): PrRemark => ({ id, author: `by-${id}`, text, cut: false, url: null, at: "", review: null });
const feedback: Feedback = {
  threads: [
    { id: "t1", path: "src/cart.ts", line: 12, resolved: false, outdated: true, comments: [said("a", "Off by <b>one</b>"), said("b", "Yes")] },
    { id: "t2", path: "src/old.ts", line: 3, resolved: true, outdated: false, comments: [said("c", "Done")] },
  ],
  conversation: Array.from({ length: 7 }, (_, n) => said(`talk${n}`, `Remark ${n}`)),
  more: false,
};

let root: Root;
let inserted: string[];
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent!.includes(name) || b.getAttribute("aria-label") === name)!;
const box = (name: string) => document.querySelector<HTMLInputElement>(`input[aria-label="Select ${name}"]`)!;
const press = (el: HTMLElement) => act(async () => el.click());

beforeEach(async () => {
  setLang("en");
  inserted = [];
  useStore.setState({ panes: ["s"], paneTabs: [["s"]] as never, insertIntoComposer: (_, text) => void inserted.push(text), openInPane: async () => {} });
  vi.spyOn(api, "prFeedback").mockResolvedValue(feedback);
  vi.spyOn(api, "checkLog").mockResolvedValue({ step: "Test", text: "FAIL cart", cut: false });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<PrFeedback id="s" pr={pr} />));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("puts what is picked into the message box and sends nothing", async () => {
  const sent = vi.spyOn(api, "prompt");
  expect(button("Put in message box").disabled).toBe(true);
  await press(box("CI / test"));
  await press(box("src/cart.ts:12"));
  await press(box("by-talk6"));
  await press(button("Put in message box"));
  expect(inserted).toHaveLength(1);
  // The log is read when it was not unfolded before
  expect(inserted[0]).toContain("> FAIL cart");
  expect(inserted[0]).toContain("by-a wrote:\n> Off by <b>one</b>");
  expect(inserted[0]).toContain("by-talk6 wrote:\n> Remark 6");
  expect(inserted[0]).not.toContain("deploy");
  expect(inserted[0]).not.toContain("Remark 5");
  expect(sent).not.toHaveBeenCalled();
  // Nothing stays picked, so a second press does not repeat it
  expect(button("Put in message box").disabled).toBe(true);
});

it("folds resolved comments and older remarks", async () => {
  const folded = box("src/old.ts:3").closest("details")!;
  expect(folded.open).toBe(false);
  expect(folded.textContent).toContain("Resolved (1)");
  expect(box("src/cart.ts:12").closest("details")).toBeNull();
  expect(box("by-talk1")).toBeNull();
  await press(button("Show 2 earlier"));
  expect(box("by-talk1")).not.toBeNull();
});

it("reads a log when it is unfolded, and has only a link for another service", async () => {
  expect(api.checkLog).not.toHaveBeenCalled();
  await press(button("CI / test"));
  expect(api.checkLog).toHaveBeenCalledWith("s", pr.url, 61);
  expect(document.querySelector("pre")!.textContent).toBe("FAIL cart");
  expect(box("deploy").closest("li")!.querySelector("[aria-expanded]")).toBeNull();
  expect(button("Open deploy on the web")).toBeDefined();
});

it("shows comments as the text they are", async () => {
  await press(button("cart.ts:12"));
  expect(document.querySelector("li b")).toBeNull();
  expect(document.body.textContent).toContain("Off by <b>one</b>");
});

it("keeps the failures usable when the comments cannot be read", async () => {
  vi.mocked(api.prFeedback).mockRejectedValue("offline");
  vi.mocked(api.checkLog).mockRejectedValue("gone");
  await press(button("Refresh"));
  expect(document.body.textContent).toContain("Could not read the comments: offline");
  await press(box("CI / test"));
  await press(button("Put in message box"));
  expect(inserted[0]).toContain("CI / test (https://github.com/acme/shop/actions/runs/5/job/61)");
});
