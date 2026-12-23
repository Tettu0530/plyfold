import { describe, expect, it } from "vitest";

import { clampZoom, MAX_ZOOM, MIN_ZOOM, stepZoom } from "./pdfZoom";

describe("pdf zoom", () => {
  it("steps to the next level from any zoom", () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1, -1)).toBe(0.9);
    // From a fit-to-width zoom between levels
    expect(stepZoom(1.37, 1)).toBe(1.5);
    expect(stepZoom(1.37, -1)).toBe(1.25);
    expect(stepZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(stepZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
  });

  it("keeps zoom in range", () => {
    expect(clampZoom(0.01)).toBe(MIN_ZOOM);
    expect(clampZoom(40)).toBe(MAX_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(1.3)).toBe(1.3);
  });
});
