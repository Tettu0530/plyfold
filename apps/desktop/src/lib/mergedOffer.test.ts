import { beforeEach, describe, expect, it, vi } from "vitest";

import { dismissMergedOffer, mergedOfferDismissed } from "./mergedOffer";

describe("mergedOffer", () => {
  beforeEach(() => {
    // Tests run without a DOM: a Map stands in for the window's storage
    const items = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
      clear: () => items.clear(),
    });
  });

  it("remembers a dismissal per session", () => {
    expect(mergedOfferDismissed("a")).toBe(false);
    dismissMergedOffer("a");
    expect(mergedOfferDismissed("a")).toBe(true);
    expect(mergedOfferDismissed("b")).toBe(false);
  });

  it("ignores what it cannot read", () => {
    localStorage.setItem("plyfold.mergedOfferDismissed.v1", "{");
    expect(mergedOfferDismissed("a")).toBe(false);
    dismissMergedOffer("a");
    expect(mergedOfferDismissed("a")).toBe(true);
  });
});
