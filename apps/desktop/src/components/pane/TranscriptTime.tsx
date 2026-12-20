// Dates and times shown in a conversation. Formatters are built once per language, since a long transcript formats a
// time for every message on each render.

import { currentLang } from "@/i18n";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";

/** Local calendar day of a time, as a number that changes at midnight */
export const dayOf = (ms: number) => {
  const d = new Date(ms);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
};

type DateFormatters = {
  relative: Intl.RelativeTimeFormat;
  daySameYear: Intl.DateTimeFormat;
  dayOtherYear: Intl.DateTimeFormat;
  hhmm: Intl.DateTimeFormat;
  fullTime: Intl.DateTimeFormat;
};

const DATE_FORMATTERS = new Map<string, DateFormatters>();

function dateFormatters(lang: string): DateFormatters {
  let cached = DATE_FORMATTERS.get(lang);
  if (!cached) {
    cached = {
      relative: new Intl.RelativeTimeFormat(lang, { numeric: "auto" }),
      daySameYear: new Intl.DateTimeFormat(lang, { month: "long", day: "numeric", weekday: "short" }),
      dayOtherYear: new Intl.DateTimeFormat(lang, { year: "numeric", month: "long", day: "numeric", weekday: "short" }),
      hhmm: new Intl.DateTimeFormat(lang, { hour: "2-digit", minute: "2-digit", hour12: false }),
      fullTime: new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "medium" }),
    };
    DATE_FORMATTERS.set(lang, cached);
  }
  return cached;
}

/** Today and yesterday by name, else the date (with the year when it is not this one) */
function dayLabel(ms: number): string {
  const fmt = dateFormatters(currentLang());
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0 || days === 1) {
    // "today" stands alone as a label, so it starts with a capital where the language has one
    const word = fmt.relative.format(-days, "day");
    return word.charAt(0).toLocaleUpperCase(currentLang()) + word.slice(1);
  }
  const sameYear = new Date(ms).getFullYear() === new Date().getFullYear();
  return (sameYear ? fmt.daySameYear : fmt.dayOtherYear).format(ms);
}

/** A divider where the day changes, like the date stamps in a chat app */
export function TimeDivider({ at }: { at: number }) {
  return (
    <div className="flex items-center gap-3 py-1 text-xs text-muted-foreground">
      <span className="h-px grow bg-border" />
      <time dateTime={new Date(at).toISOString()}>{dayLabel(at)}</time>
      <span className="h-px grow bg-border" />
    </div>
  );
}

/** A time of day (24-hour, no seconds) */
export const hhmm = (ms: number) => dateFormatters(currentLang()).hhmm.format(ms);
export const fullTime = (ms: number) => dateFormatters(currentLang()).fullTime.format(ms);

/** When a message was sent: beside its bubble, on hover (or always with the turn stats setting) */
export function SentAt({ at }: { at: number }) {
  const always = useStore((s) => s.settings.turn_stats_always === true);
  return (
    <time
      dateTime={new Date(at).toISOString()}
      title={fullTime(at)}
      className={cn(
        "shrink-0 pb-1.5 font-mono text-xs text-muted-foreground tabular",
        !always && "opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 motion-reduce:transition-none",
      )}
    >
      {hhmm(at)}
    </time>
  );
}
