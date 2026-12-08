// lib/format.ts and time formats (elapsed, minutes ago, etc.)
import type { format as source } from "../ja/format";

export const format: Record<keyof typeof source, string> = {
  now: "ahora",
  minutes: "{n}m",
  hours: "{n}h",
  yesterday: "ayer",
  days: "{n}d",
  noRepo: "(sin repositorio)",
};
