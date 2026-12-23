// Zoom levels for the PDF viewer.

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 5;
const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

export const clampZoom = (z: number) => (Number.isFinite(z) ? Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z)) : 1);

/** The next zoom level up (`dir` 1) or down (-1) from `z`, which may sit between levels (fit to width) */
export function stepZoom(z: number, dir: 1 | -1): number {
  const eps = 0.001;
  if (dir === 1) return STEPS.find((s) => s > z + eps) ?? MAX_ZOOM;
  for (let i = STEPS.length - 1; i >= 0; i--) if (STEPS[i] < z - eps) return STEPS[i];
  return MIN_ZOOM;
}
