import { env } from "cloudflare:workers";
import { CurtailmentCause, CurtailmentDay } from "../services/curtailment/curtailment";
import { getWriteTimes } from "./writeTimes";

/**
 * How curtailment is stored, in the dispatch bucket: each day's (e.g. curtailment-day-20261218), as the API returns it,
 * and each month's days' energy (e.g. curtailment-month-202612), so a range of days doesn't read each one. Days are NZ
 * dates like 2026-12-18.
 */

const DAY_PREFIX = "curtailment-day-";
const MONTH_PREFIX = "curtailment-month-";

// the first day there's curtailment for: the dispatch backfill (see backfillDispatched) only goes back to when Kaiwera
// Downs was commissioned
export const CURTAILMENT_START = "2023-08-01";

// the latest day (YYYY-MM-DD) every day up to has had its curtailment calculated, if it could be, in KV with
// CheckpointMetadata
export const CURTAILMENT_THROUGH_KEY = "latestCurtailmentDate";

// null before any day has been calculated
export function getCurtailmentThrough(): Promise<string | null> {
  return env.dispatch_kv.get(CURTAILMENT_THROUGH_KEY);
}

// the latest day (YYYY-MM-DD) with its curtailment saved, which can be before the curtailed-through day when the days
// after it were missing their dispatch or offers
const LATEST_DAY_KEY = "latestCurtailmentDay";

// null before any day has been saved
export function getLatestCurtailmentDay(): Promise<string | null> {
  return env.dispatch_kv.get(LATEST_DAY_KEY);
}

// each day of a month's curtailed units' energy (MWh) by cause, by day then unit. units that weren't curtailed that day
// are left out
export type CurtailmentMonth = Record<string, Record<string, Record<CurtailmentCause, number>>>;

const dayKey = (date: string) => DAY_PREFIX + date.replace(/-/g, "");
const monthKey = (month: string) => MONTH_PREFIX + month.replace(/-/g, "");

async function readJson<T>(key: string): Promise<T | null> {
  const file = await env.dispatch.get(key);
  return file ? ((await file.json()) as T) : null;
}

export function readCurtailmentDay(date: string): Promise<CurtailmentDay | null> {
  return readJson<CurtailmentDay>(dayKey(date));
}

// when each day was last calculated (ms since epoch), by day
export function getCurtailmentWriteTimes(): Promise<Map<string, number>> {
  return getWriteTimes(DAY_PREFIX);
}

// month is e.g. 2026-12
export function readCurtailmentMonth(month: string): Promise<CurtailmentMonth | null> {
  return readJson<CurtailmentMonth>(monthKey(month));
}

/**
 * Saves the days, and their energy to their months' files. Days a month's file already has are replaced, as a day is
 * recalculated when EMI republishes its dispatch.
 */
export async function saveCurtailmentDays(days: CurtailmentDay[]) {
  await Promise.all(days.map((day) => env.dispatch.put(dayKey(day.date), JSON.stringify(day))));

  const byMonth = Map.groupBy(days, (day) => day.date.slice(0, 7));
  for (const [month, monthDays] of byMonth) {
    const file = (await readCurtailmentMonth(month)) ?? {};
    for (const day of monthDays) {
      file[day.date] = Object.fromEntries(
        Object.entries(day.energy).filter(([, causes]) =>
          Object.values(causes).some((energy) => energy > 0),
        ),
      );
    }
    await env.dispatch.put(monthKey(month), JSON.stringify(sortKeys(file)));
  }

  const latest = days
    .map((day) => day.date)
    .sort()
    .at(-1);
  const previous = await getLatestCurtailmentDay();
  if (latest && (!previous || latest > previous)) {
    await env.dispatch_kv.put(LATEST_DAY_KEY, latest);
  }
}

function sortKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
}
