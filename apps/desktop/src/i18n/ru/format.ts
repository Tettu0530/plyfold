// lib/format.ts and time formats (elapsed, minutes ago, etc.)
import type { format as source } from "../ja/format";

export const format: Record<keyof typeof source, string> = {
  now: "сейчас",
  minutes: "{n} мин",
  hours: "{n} ч",
  yesterday: "вчера",
  days: "{n} дн.",
  noRepo: "(без репозитория)",
};
