import { afterEach, describe, expect, it, vi } from "vitest";

import { dropPointToCss, dropScopeOf, isDropElementActive, pickDropTarget, type DropTarget } from "./drop";

/** Minimal fake DOM node supporting parent/child containment, attributes, and visibility for Node-env tests */
class FakeElement {
  parent: FakeElement | null = null;
  children: FakeElement[] = [];
  attrs = new Map<string, string>();
  visibility = "visible";
  connected = true;

  constructor(attrs: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }

  get isConnected(): boolean {
    if (!this.connected) return false;
    let cur = this.parent;
    while (cur) {
      if (!cur.connected) return false;
      cur = cur.parent;
    }
    return true;
  }

  append(...nodes: FakeElement[]): this {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
    return this;
  }

  contains(other: unknown): boolean {
    let cur = other as FakeElement | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parent;
    }
    return false;
  }

  matches(selector: string): boolean {
    if (selector === "[inert]") return this.attrs.has("inert");
    if (selector === "[data-drop-scope]") return this.attrs.has("data-drop-scope");
    if (selector === "[role='tabpanel']") return this.attrs.get("role") === "tabpanel";
    if (selector === "[data-pane-index]") return this.attrs.has("data-pane-index");
    return false;
  }

  closest(selector: string): FakeElement | null {
    if (this.matches(selector)) return this;
    let cur = this.parent;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  asHtml(): HTMLElement {
    return this as unknown as HTMLElement;
  }
}

function makeTarget(el: () => HTMLElement | null): DropTarget {
  return { el, onOver: () => {}, onDrop: () => {} };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("dropScopeOf", () => {
  it("prefers [data-drop-scope] over tabpanel and pane-index ancestors", () => {
    const pane = new FakeElement({ "data-pane-index": "0" });
    const tabpanel = new FakeElement({ role: "tabpanel" });
    const scope = new FakeElement({ "data-drop-scope": "" });
    const box = new FakeElement();
    pane.append(tabpanel.append(scope.append(box)));

    expect(dropScopeOf(box.asHtml())).toBe(scope.asHtml());
  });

  it("falls back to [role='tabpanel'] before [data-pane-index] and the box itself", () => {
    const pane = new FakeElement({ "data-pane-index": "0" });
    const tabpanel = new FakeElement({ role: "tabpanel" });
    const boxInTab = new FakeElement();
    pane.append(tabpanel.append(boxInTab));
    expect(dropScopeOf(boxInTab.asHtml())).toBe(tabpanel.asHtml());

    const standalone = new FakeElement();
    expect(dropScopeOf(standalone.asHtml())).toBe(standalone.asHtml());
    expect(dropScopeOf(null)).toBeNull();
  });
});

describe("pickDropTarget", () => {
  it("routes drops to the active tab even when an inactive background tab was registered first", () => {
    const pane = new FakeElement({ "data-pane-index": "0" });
    const tabA = new FakeElement({ role: "tabpanel", inert: "" });
    tabA.visibility = "hidden";
    const scopeA = new FakeElement({ "data-drop-scope": "" });
    const boxA = new FakeElement();
    tabA.append(scopeA.append(boxA));

    const tabB = new FakeElement({ role: "tabpanel" });
    const scopeB = new FakeElement({ "data-drop-scope": "" });
    const boxB = new FakeElement();
    const transcriptB = new FakeElement();
    tabB.append(scopeB.append(transcriptB, boxB));

    pane.append(tabA, tabB);

    vi.stubGlobal("getComputedStyle", (el: FakeElement) => {
      let cur: FakeElement | null = el;
      while (cur) {
        if (cur.visibility === "hidden") return { visibility: "hidden" };
        cur = cur.parent;
      }
      return { visibility: "visible" };
    });

    // Session A registered before Session B (the exact bug scenario)
    const targetA = makeTarget(() => dropScopeOf(boxA.asHtml()));
    const targetB = makeTarget(() => dropScopeOf(boxB.asHtml()));

    expect(pickDropTarget([targetA, targetB], transcriptB.asHtml())).toBe(targetB);

    // Switching active tab back to Session A routes drops to Session A
    tabA.attrs.delete("inert");
    tabA.visibility = "visible";
    tabB.attrs.set("inert", "");
    tabB.visibility = "hidden";

    expect(pickDropTarget([targetA, targetB], boxA.asHtml())).toBe(targetA);
    expect(pickDropTarget([targetA, targetB], transcriptB.asHtml())).toBeNull();
  });

  it("separates main session drops from SideChat/Review side panel drops within the same pane", () => {
    const pane = new FakeElement({ "data-pane-index": "0" });
    const tabpanel = new FakeElement({ role: "tabpanel" });

    const mainScope = new FakeElement({ "data-drop-scope": "" });
    const mainTranscript = new FakeElement();
    const mainBox = new FakeElement();
    mainScope.append(mainTranscript, mainBox);

    const sideScope = new FakeElement({ "data-drop-scope": "" });
    const sideTranscript = new FakeElement();
    const sideBox = new FakeElement();
    sideScope.append(sideTranscript, sideBox);

    pane.append(tabpanel.append(mainScope, sideScope));

    const mainTarget = makeTarget(() => dropScopeOf(mainBox.asHtml()));
    const sideTarget = makeTarget(() => dropScopeOf(sideBox.asHtml()));

    // Main target registered first, yet dropping on SideChat hits sideTarget
    expect(pickDropTarget([mainTarget, sideTarget], sideTranscript.asHtml())).toBe(sideTarget);
    expect(pickDropTarget([mainTarget, sideTarget], mainTranscript.asHtml())).toBe(mainTarget);

    // When a side panel tab without a composer (e.g. Files/Plan) is shown, drops on it do not bleed to main
    expect(pickDropTarget([mainTarget], sideTranscript.asHtml())).toBeNull();
  });

  it("prefers the innermost matching target when scopes are nested", () => {
    const outer = new FakeElement({ "data-drop-scope": "" });
    const inner = new FakeElement({ "data-drop-scope": "" });
    const leaf = new FakeElement();
    outer.append(inner.append(leaf));

    const outerTarget = makeTarget(() => outer.asHtml());
    const innerTarget = makeTarget(() => inner.asHtml());

    expect(pickDropTarget([outerTarget, innerTarget], leaf.asHtml())).toBe(innerTarget);
    expect(pickDropTarget([innerTarget, outerTarget], leaf.asHtml())).toBe(innerTarget);
  });

  it("returns null when an overlay covers the pane", () => {
    const root = new FakeElement();
    const paneScope = new FakeElement({ "data-drop-scope": "" });
    const overlay = new FakeElement();
    const overlayDialog = new FakeElement();
    root.append(paneScope, overlay.append(overlayDialog));

    const paneTarget = makeTarget(() => paneScope.asHtml());
    expect(pickDropTarget([paneTarget], overlayDialog.asHtml())).toBeNull();
    expect(pickDropTarget([paneTarget], null)).toBeNull();
  });

  it("ignores disconnected, inert, and hidden targets", () => {
    const disconnected = new FakeElement({ "data-drop-scope": "" });
    disconnected.connected = false;
    expect(isDropElementActive(disconnected.asHtml())).toBe(false);

    const inertParent = new FakeElement({ inert: "" });
    const child = new FakeElement({ "data-drop-scope": "" });
    inertParent.append(child);
    expect(isDropElementActive(child.asHtml())).toBe(false);

    vi.stubGlobal("getComputedStyle", () => ({ visibility: "hidden" }));
    const hidden = new FakeElement({ "data-drop-scope": "" });
    expect(isDropElementActive(hidden.asHtml())).toBe(false);
  });
});

describe("dropPointToCss", () => {
  it("converts physical coordinates using OS scale and UI zoom on macOS Retina", () => {
    // 1000 logical px window (2000 physical px at 2x), zoomed to 125% -> 800 CSS px viewport.
    // A drop at 45% across the window (900 physical px) must map to 360 CSS px (left pane), not 450 (right pane).
    expect(dropPointToCss({ x: 900, y: 500 }, { osScale: 2, devicePixelRatio: 2, zoom: 1.25, isWindows: false })).toEqual({ x: 360, y: 200 });

    // Zoomed out to 80% -> 1250 CSS px viewport.
    expect(dropPointToCss({ x: 1000, y: 400 }, { osScale: 2, devicePixelRatio: 2, zoom: 0.8, isWindows: false })).toEqual({ x: 625, y: 250 });
  });

  it("converts physical coordinates using OS scale and UI zoom on Windows WebView2", () => {
    // 150% DPI (1.5) + 125% zoom -> devicePixelRatio is 1.875, osScale is 1.5.
    expect(dropPointToCss({ x: 675, y: 375 }, { osScale: 1.5, devicePixelRatio: 1.875, zoom: 1.25, isWindows: true })).toEqual({ x: 360, y: 200 });
  });

  it("falls back cleanly before Tauri scaleFactor resolves", () => {
    // macOS/Linux: devicePixelRatio excludes zoom, so multiply by zoom
    expect(dropPointToCss({ x: 900, y: 500 }, { osScale: null, devicePixelRatio: 2, zoom: 1.25, isWindows: false })).toEqual({ x: 360, y: 200 });

    // Windows WebView2: devicePixelRatio already includes zoom, so don't double-divide
    expect(dropPointToCss({ x: 675, y: 375 }, { osScale: null, devicePixelRatio: 1.875, zoom: 1.25, isWindows: true })).toEqual({ x: 360, y: 200 });
  });
});
