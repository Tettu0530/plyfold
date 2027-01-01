// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { t } from "@/i18n";
import type { PendingMail, SessionDetails } from "@/lib/types";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useStore, type Queued } from "@/state/store";
import { CommandLayer } from "./CommandLayer";
import { Composer } from "./Composer";
import { hasChoices } from "./SessionOptions";

const info: SessionDetails = {
  config: [
    { id: "model", name: "Model", category: "model", current: "m1", choices: [{ value: "m1", name: "Model One" }] },
    { id: "mode", name: "Mode", category: "mode", current: "plan", choices: [{ value: "plan", name: "Plan" }] },
  ],
  modes: [],
  current_mode: null,
  context_used: 25,
  context_size: 100,
  cost: null,
  reported_model: null,
  last_turn: null,
  total: { input: 0, output: 0, cached_read: 0, cached_write: 0, thought: 0, total: 0 },
} as unknown as SessionDetails;

const queued = (key: string, patch: Partial<Queued> = {}): Queued => ({ key, text: `Message ${key}\nsecond line`, attachments: [], ...patch });
const composer = (props: Partial<React.ComponentProps<typeof Composer>> = {}) => (
  <TooltipProvider>
    <Composer scope="s1" agent="mock" info={info} disabled={false} placeholder="Say something" onSend={() => {}} onSet={() => {}} {...props} />
  </TooltipProvider>
);
const render = (props?: Parameters<typeof composer>[0]) => renderToStaticMarkup(composer(props));

it("shows the context share and the pickers, unless they are hidden", () => {
  const html = render();
  expect(html).toContain(`${t("composer.contextDetails")} 25%`);
  expect(html).toContain("Model One");
  expect(html).toContain('aria-label="' + t("composer.send") + '"');
  expect(render({ noPickers: true })).not.toContain("Model One");
  expect(hasChoices(info)).toBe(true);
  expect(hasChoices(null)).toBe(false);
});

it("lists queued messages by their first line, with the one being edited as a text box", () => {
  const html = render({ busy: true, queue: [queued("a"), queued("b", { editing: true })] });
  expect(html).toContain("data-composer-queue");
  expect(html).toContain(t("composer.queueSendAfterTurn"));
  expect(html).toContain("Message a");
  expect(html).not.toContain("Message a\nsecond line");
  expect(html).toContain("Message b\nsecond line</textarea>");
  expect(render({ queue: [] })).not.toContain("data-composer-queue");
});

it("lists messages from other sessions waiting to go in, opened to the whole text", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const mail = { id: "m1", from: { id: "s2", title: "Other" }, text: "Hello there\nmore", reply: false } as PendingMail;
  useStore.setState({ mail: { s1: [mail] } });
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(composer({ busy: true })));
  const list = host.querySelector("[data-composer-mail]")!;
  expect(list.textContent).toContain("Hello there");
  expect(list.textContent).not.toContain("more");
  act(() => list.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  expect(list.textContent).toContain("Hello there\nmore");
  act(() => useStore.setState({ mail: {} }));
  expect(host.querySelector("[data-composer-mail]")).toBeNull();
  act(() => root.unmount());
});

it("draws the command and its hint behind the text", () => {
  const html = renderToStaticMarkup(<CommandLayer text="/review now" head={7} ghost=" [path]" textRef={{ current: null }} recipients={null} />);
  expect(html).toContain('<span class="text-command">/review</span> now');
  expect(html).toContain(" [path]</span>");
});

it("takes text put into the box once, also when the box is shown again", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.body.appendChild(document.createElement("div"));
  const shown = () => {
    const root = createRoot(host);
    act(() => root.render(composer({ scope: "taken" })));
    const text = host.querySelector("textarea")!.value;
    act(() => root.unmount());
    return text;
  };
  useStore.getState().insertIntoComposer("taken", "From the PR");
  expect(shown()).toBe("From the PR");
  expect(shown()).toBe("From the PR");
  useStore.getState().insertIntoComposer("taken", "More");
  expect(shown()).toBe("From the PR\n\nMore");
  host.remove();
});

it("moves to the full path typed after /cd, and sends nothing", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const moved: string[] = [];
  const sent: string[] = [];
  const onCd = async (path: string) => (moved.push(path), null);
  for (const typed of ["/cd D:\\work\\other", '/cd "/Users/me/My App"', "/cd src"]) {
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(composer({ root: "/repo", onCd, onSend: (text) => void sent.push(text) })));
    const field = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, typed);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.send")}"]`)!.click());
    act(() => root.unmount());
  }
  expect(moved).toEqual(["D:\\work\\other", "/Users/me/My App", "/repo/src"]);
  expect(sent).toEqual([]);
});
