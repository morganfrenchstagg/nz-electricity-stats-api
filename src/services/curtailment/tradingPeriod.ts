const INTERVAL_MS = 5 * 60 * 1000;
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

/**
 * When an interval of a dispatch day ends, as the NZ time of the next one (e.g. 2026-12-19T00:00:00 for
 * 2026-12-18T23:55:00). When daylight saving starts, 01:55 ends at 03:00.
 */
export function intervalEndOf(interval: string): string {
  const time = fromNzLocalTime(interval);
  if (time === null) {
    throw new Error(`${interval} isn't a time in NZ`);
  }
  return toNzLocalTime(time + INTERVAL_MS);
}
