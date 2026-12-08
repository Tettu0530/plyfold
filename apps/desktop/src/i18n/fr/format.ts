// lib/format.ts and time formats (elapsed, minutes ago, etc.)
import type { format as source } from "../ja/format";

export const format: Record<keyof typeof source, string> = {
  now: "à l'instant",
  minutes: "{n} min",
  hours: "{n} h",
  yesterday: "hier",
  days: "{n} j",
  noRepo: "(aucun dépôt)",
};
