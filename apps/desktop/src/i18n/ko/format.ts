// lib/format.ts and time formats (elapsed, minutes ago, etc.)
import type { format as source } from "../ja/format";

export const format: Record<keyof typeof source, string> = {
  now: "지금",
  minutes: "{n}분",
  hours: "{n}시간",
  yesterday: "어제",
  days: "{n}일",
  noRepo: "(저장소 없음)",
};
