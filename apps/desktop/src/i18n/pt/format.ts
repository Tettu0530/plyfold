// lib/format.ts and time formats (elapsed, minutes ago, etc.)
import type { format as source } from "../ja/format";

export const format: Record<keyof typeof source, string> = {
  now: "agora",
  minutes: "{n}m",
  hours: "{n}h",
  yesterday: "ontem",
  days: "{n}d",
  noRepo: "(sem repositório)",
};
