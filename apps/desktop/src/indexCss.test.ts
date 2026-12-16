import { expect, it } from "vitest";
// Read as text: vitest leaves CSS imports empty
const css: string = await import("node:fs").then((fs) => fs.readFileSync(new URL("./index.css", import.meta.url), "utf8"));

// The pause rule must reach pseudo-elements too: the shimmer sweep is a ::after animation
it("pauses animations and their pseudo-elements where nothing can be seen", () => {
  const start = css.indexOf("/* Nothing moves where it cannot be seen");
  const rule = css.slice(start, css.indexOf("}", start));
  for (const place of ['[role="tabpanel"].invisible', "[data-sidebar-closed]", "html[data-window-hidden]"]) expect(rule).toContain(place);
  expect(rule).toMatch(/\*::before/);
  expect(rule).toMatch(/\*::after/);
  expect(rule).toContain("animation-play-state: paused");
});
