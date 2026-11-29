export type UsagePeriod = "today" | "week" | "month";

/** Start of the selected calendar period in the machine's local time zone. */
export function usagePeriodStart(period: UsagePeriod, now = new Date()): number {
  const start = new Date(now);
  if (period === "week") start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  if (period === "month") start.setDate(1);
  return start.setHours(0, 0, 0, 0);
}
