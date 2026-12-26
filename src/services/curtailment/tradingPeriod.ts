import { addDays } from "../nzDateTime";

const HALF_HOUR_MS = 30 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const nzLocalTimeFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Pacific/Auckland",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

// e.g. 2026-12-18T00:00:00 for a time that's midnight in NZ
function toNzLocalTime(ms: number): string {
  const parts = Object.fromEntries(
    nzLocalTimeFormat.formatToParts(ms).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

// when an NZ time (e.g. 2026-12-18T18:30:00) is, in ms since epoch. NZ is 12 or 13 hours ahead of UTC, so it's
// whichever of those gives the time back. in the hour that repeats when daylight saving ends both do, and it's the
// later one, as that's the one a dispatch day keeps (see readEmiDailyFile)
function fromNzLocalTime(time: string): number | null {
  const asUtc = Date.parse(time + "Z");
  for (const offsetHours of [12, 13]) {
    const ms = asUtc - offsetHours * HOUR_MS;
    if (toNzLocalTime(ms) === time) {
      return ms;
    }
  }
  return null;
}

/**
 * The trading period an interval of a dispatch day is in, from its NZ time (e.g. 2026-12-18T18:30:00 is 38). They count
 * each half hour from midnight, so there are 46 on the day daylight saving starts and 50 on the day it ends.
 */
export function tradingPeriodOf(interval: string): number {
  const time = fromNzLocalTime(interval);
  // midnight is never skipped or repeated in NZ
  const midnight = fromNzLocalTime(interval.slice(0, 10) + "T00:00:00");
  if (time === null || midnight === null) {
    throw new Error(`${interval} isn't a time in NZ`);
  }
  return Math.floor((time - midnight) / HALF_HOUR_MS) + 1;
}

// EMI's daily files leave out a few intervals a day. the longest gap is usually 20 minutes, so one over an hour is a file
// missing part of the day, rather than what was dispatched at the start of it being held through it
const MAX_INTERVAL_MINUTES = 60;

/**
 * How long what was dispatched in an interval was held (minutes), from its NZ time and the next interval the day has:
 * until that one, as units stay at what they were dispatched to until they're dispatched again, or midnight without one.
 */
export function intervalMinutes(interval: string, next: string | undefined): number {
  const nextTime = next ?? addDays(interval.slice(0, 10), 1) + "T00:00:00";
  const minutesByClock = (Date.parse(nextTime + "Z") - Date.parse(interval + "Z")) / 60_000;
  const minutes = (fromNzLocalTime(nextTime)! - fromNzLocalTime(interval)!) / 60_000;
  // when daylight saving starts the clock skips an hour, and when it ends a day only keeps the second time through the
  // hour that repeats, so whichever's shorter leaves that hour out
  return Math.min(minutesByClock, minutes, MAX_INTERVAL_MINUTES);
}
