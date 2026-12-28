// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { quoteBlock } from "@/lib/quote";
import { useStore } from "@/state/store";
import type { SlashCommand } from "@/lib/types";
import { Composer } from "./Composer";
import { UserPrompt } from "./transcriptMessages";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hosts: (() => void)[] = [];
afterEach(() => {
  act(() => hosts.splice(0).forEach((gone) => gone()));
  useStore.setState({ quotes: {} });
});

function show(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(node));
  hosts.push(() => {
    root.unmount();
    host.remove();
  });
  return host;
}

const commands: SlashCommand[] = [{ name: "compact", description: "", hint: null }];

function box(scope: string) {
  const onSend = vi.fn();
  const host = show(
    <Composer scope={scope} agent="claude" info={null} disabled={false} placeholder="" commands={commands} onSend={onSend} onSet={() => {}} noPickers />,
  );
  const send = (text: string) => {
    act(() => useStore.getState().insertIntoComposer(scope, text));
    act(() => host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  };
  return { host, onSend, send };
}

it("sends the quote ahead of the message, once", () => {
  const { host, onSend, send } = box("r1");
  act(() => useStore.getState().replyTo("r1", " the second plan "));
  expect(host.querySelector("[data-quote]")?.textContent).toBe("the second plan");
  send("this one");
  expect(onSend).toHaveBeenLastCalledWith("> the second plan\n\nthis one", []);
  expect(host.querySelector("[data-quote]")).toBeNull();
  send("and then");
  expect(onSend).toHaveBeenLastCalledWith("and then", []);
});

it("keeps the quote back from a command, and lets it be removed", () => {
  const { host, onSend, send } = box("r2");
  act(() => useStore.getState().replyTo("r2", "a plan"));
  send("/compact");
  expect(onSend).toHaveBeenLastCalledWith("/compact", []);
  act(() => host.querySelector<HTMLButtonElement>("[data-quote] button")!.click());
  expect(useStore.getState().quotes).toEqual({});
});

it("goes to what is quoted, and opens the quote when that is not here", () => {
  const toQuoted = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const host = show(
    <UserPrompt text={quoteBlock("a plan") + "yes"} commands={[]} query="" active={null} expanded={false} setExpanded={() => {}} toQuoted={toQuoted} />,
  );
  expect(host.querySelector("[data-said]")?.textContent).toBe("yes");
  const quote = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  act(() => quote.click());
  expect(toQuoted).toHaveBeenCalledWith("a plan");
  expect(quote.getAttribute("aria-expanded")).toBe("false");
  act(() => quote.click());
  expect(quote.getAttribute("aria-expanded")).toBe("true");
});
