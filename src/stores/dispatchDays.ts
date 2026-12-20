import { env } from "cloudflare:workers";
import { CheckpointMetadata } from "../models/checkpointMetadata";
import { HistoricalDispatchRecord } from "../models/historicalDispatchRecord";
import { MeteredGenerationRecord } from "../models/meteredGenerationRecord";
import { RealTimeDispatch } from "../models/realTimeDispatch";
import { LiveTail, Timeseries } from "../models/timeseries";
import {
  filterTimeseriesSince,
  generateTimeseries,
  liveTailCovers,
  toLiveTail,
} from "../services/timeseries/timeseries";
import { todayInNz, toIsoDate } from "../services/nzDateTime";

/**
 * How each dispatch day is stored, in the dispatch bucket: EMI daily files, metered days, live days and the live tail,
 * with the synced-through day in KV. Days are NZ dates like 2026-10-14, which the keys have as 20261014.
 */

// the first day whose dispatch day is its EMI daily file, and the dispatch aggregates' first day from them. EMI's first
// file (10 September 2020) only starts at 9:35am, so that day and every one before it are metered days
export const DISPATCH_AGGREGATES_START = "2020-09-11";

// the one exception to a dispatch day's source: EMI's first, partial, daily file. its day is a metered day like the days
// before it, but until the metered backfill has written that day it falls back to EMI's partial file
const PARTIAL_EMI_DAILY_FILE_DAY = "2020-09-10";

// EMI's daily file for each day (e.g. dispatch-20261014), as its records by interval
const EMI_DAILY_FILE_PREFIX = "dispatch-";

// each metered day (e.g. metered-19970801), as its records by trading period
const METERED_DAY_PREFIX = "metered-";

// each live day (e.g. live-dispatch-20261014), stored as readDispatchDay returns it, so a request only reads and
// filters one object. it's deleted once its EMI daily file has been aggregated (see pruneLiveDays)
const LIVE_DAY_PREFIX = "live-dispatch-";

// the live tail (see toLiveTail), so a request for the intervals since one a client already has doesn't have to read
// the whole live day
const LIVE_TAIL_KEY = "live-dispatch-tail";

// the synced-through day in KV, as YYYYMMDD with CheckpointMetadata
const SYNCED_THROUGH_KEY = "latestDailySyncDate";

// the dispatched-through day in KV, as YYYY-MM-DD (see getDispatchedThrough)
const DISPATCHED_THROUGH_KEY = "latestBackfilledDispatched";

// EMI's records for each interval of a day, by the interval's NZ time (e.g. 2026-10-14T21:55:00). a unit's g is its
// InitialMegawatts
export type EmiDailyFileIntervals = Record<string, HistoricalDispatchRecord[]>;

// a metered day's records for each trading period, by when it starts
export type MeteredDayPeriods = Record<string, MeteredGenerationRecord[]>;

type DispatchDaySource = "emiDailyFile" | "meteredDay" | "liveDay";

export type DispatchDay = {
  // each node's generation less load and price in each interval (or trading period)
  timeseries: Timeseries;
  source: DispatchDaySource;
  intervalMinutes: number; // 30 for a metered day's trading periods, otherwise 5
  latestInterval: string | null; // the NZ time of the day's latest interval, even when since leaves it out
};

// e.g. 2026-10-14 => 20261014
function toKeyDate(date: string): string {
  return date.replace(/-/g, "");
}

const emiDailyFileKey = (date: string) => EMI_DAILY_FILE_PREFIX + toKeyDate(date);
const meteredDayKey = (date: string) => METERED_DAY_PREFIX + toKeyDate(date);
const liveDayKey = (date: string) => LIVE_DAY_PREFIX + toKeyDate(date);

async function readJson<T>(key: string): Promise<T | null> {
  const file = await env.dispatch.get(key);
  return file ? ((await file.json()) as T) : null;
}

export async function saveEmiDailyFile(date: string, intervals: EmiDailyFileIntervals) {
  await env.dispatch.put(emiDailyFileKey(date), JSON.stringify(intervals));
}

// records when it moved, for the stale data check
export async function markSyncedThrough(date: string) {
  const metadata: CheckpointMetadata = { updatedAt: Date.now() };
  await env.dispatch_kv.put(SYNCED_THROUGH_KEY, toKeyDate(date), { metadata });
}

// when each stored EMI daily file for a day after the given one (or every one) was written (ms since epoch), by day, so
// the daily sync can tell which EMI has republished since
export async function getEmiDailyFileWriteTimes(after?: string): Promise<Map<string, number>> {
  const writeTimes = new Map<string, number>();
  let cursor: string | undefined;

  do {
    const listing = await env.dispatch.list({
      prefix: EMI_DAILY_FILE_PREFIX,
      startAfter: after && emiDailyFileKey(after),
      cursor,
    });
    for (const object of listing.objects) {
      writeTimes.set(
        toIsoDate(object.key.slice(EMI_DAILY_FILE_PREFIX.length)),
        object.uploaded.getTime(),
      );
    }
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);

  return writeTimes;
}

export async function saveMeteredDay(date: string, periods: MeteredDayPeriods) {
  await env.dispatch.put(meteredDayKey(date), JSON.stringify(periods));
}

// adds the real-time dispatch's interval to its live day, and makes the live tail from it
export async function saveLiveInterval(rtdData: RealTimeDispatch[]) {
  const date = rtdData[0]!.FiveMinuteIntervalDatetime.slice(0, 10);
  const day = await readLiveDay(date);
  const updated = generateTimeseries(day ?? { series: [], data: [], pricing: [] }, rtdData);
  // the day first, so the tail is never ahead of it
  await env.dispatch.put(liveDayKey(date), JSON.stringify(updated));
  await env.dispatch.put(LIVE_TAIL_KEY, JSON.stringify(toLiveTail(updated, date)));
}

/**
 * A dispatch day, or null if no source has it. Before 11 September 2020 it's the metered day, and from then the EMI
 * daily file, or until EMI publishes it the live day. Today is only ever a live day, as EMI publishes each day's file
 * the day after. since (an NZ time of day, e.g. 21:55:00) only keeps the intervals after it, for clients polling
 * today's for new ones, which the live tail answers when it has every one of them.
 */
export async function readDispatchDay(date: string, since?: string): Promise<DispatchDay | null> {
  const sinceTime = since && `${date}T${since}`;
  if (date >= todayInNz()) {
    return readLiveDispatchDay(date, sinceTime);
  }

  if (date < DISPATCH_AGGREGATES_START) {
    const metered = await readJson<MeteredDayPeriods>(meteredDayKey(date));
    if (metered) {
      return toDispatchDay(metered, "meteredDay", sinceTime);
    }
    const partial = date === PARTIAL_EMI_DAILY_FILE_DAY ? await readEmiDailyFile(date) : null;
    return partial && toDispatchDay(partial, "emiDailyFile", sinceTime);
  }

  const file = await readEmiDailyFile(date);
  return file
    ? toDispatchDay(file, "emiDailyFile", sinceTime)
    : readLiveDispatchDay(date, sinceTime);
}

function toDispatchDay(
  intervals: EmiDailyFileIntervals | MeteredDayPeriods,
  source: "emiDailyFile" | "meteredDay",
  since?: string,
): DispatchDay {
  const timeseries = toTimeseries(intervals);
  return {
    timeseries: since ? filterTimeseriesSince(timeseries, since) : timeseries,
    source,
    intervalMinutes: source === "meteredDay" ? 30 : 5,
    latestInterval: timeseries.data.at(-1)?.[0] ?? null,
  };
}

async function readLiveDispatchDay(date: string, since?: string): Promise<DispatchDay | null> {
  const tail = since ? await readJson<LiveTail>(LIVE_TAIL_KEY) : null;
  const live = since && tail && liveTailCovers(tail, date, since) ? tail : await readLiveDay(date);
  if (!live || live.data.length === 0) {
    return null;
  }

  return {
    timeseries: since
      ? filterTimeseriesSince(live, since)
      : { series: live.series, data: live.data, pricing: live.pricing },
    source: "liveDay",
    intervalMinutes: 5,
    latestInterval: live.data[live.data.length - 1][0],
  };
}

// EMI's daily files leave out most nodes while they're at 0MW generation and load, so a node missing from an interval
// is 0 rather than unknown. intervals missing from the file entirely are still left out. metered days have no prices,
// so their prices are all null
function toTimeseries(
  intervals: Record<string, (HistoricalDispatchRecord | MeteredGenerationRecord)[]>,
): Timeseries {
  const series = [
    ...new Set(Object.values(intervals).flatMap((records) => records.map((record) => record.p))),
  ];
  const columns = new Map(series.map((node, index) => [node, index + 1]));

  const data = [] as (string | number)[][];
  const pricing = [] as (string | number | null)[][];

  for (const [timestamp, records] of Object.entries(intervals)) {
    const dataRow: (string | number)[] = [timestamp, ...series.map(() => 0)];
    const priceRow: (string | number | null)[] = [timestamp, ...series.map(() => null)];

    for (const record of records) {
      dataRow[columns.get(record.p)!] = +record.g - +record.l;
      priceRow[columns.get(record.p)!] = "c" in record ? +record.c : null;
    }

    data.push(dataRow);
    pricing.push(priceRow);
  }

  return { series, data, pricing };
}

// the days of the EMI daily files stored after a day (or every one), oldest first and at most limit of them, with the
// synced-through day they stop at. never past it, as the daily sync can be about to replace the files after it (e.g.
// while it re-syncs them). null before the daily dispatch has been synced
export async function listEmiDailyFiles(
  after: string | null,
  limit: number,
): Promise<{ dates: string[]; syncedThrough: string } | null> {
  const syncedThrough = await getSyncedThrough();
  if (!syncedThrough) {
    return null;
  }

  const listing = await env.dispatch.list({
    prefix: EMI_DAILY_FILE_PREFIX,
    startAfter: after ? emiDailyFileKey(after) : undefined,
    limit,
  });
  const dates = listing.objects
    .map((object) => object.key.slice(EMI_DAILY_FILE_PREFIX.length))
    .filter((date) => /^\d{8}$/.test(date))
    .map(toIsoDate)
    .filter((date) => date <= syncedThrough.date);
  return { dates, syncedThrough: syncedThrough.date };
}

// an EMI daily file's records as EMI published them, or null if it isn't stored. unlike readDispatchDay, the repeated
// RTD runs in the hour that repeats when daylight saving ends are kept apart, and each unit's load is kept from its
// generation
export function readEmiDailyFile(date: string): Promise<EmiDailyFileIntervals | null> {
  return readJson<EmiDailyFileIntervals>(emiDailyFileKey(date));
}

// a live day's intervals so far, or null if there isn't one (e.g. it's been pruned)
export function readLiveDay(date: string): Promise<Timeseries | null> {
  return readJson<Timeseries>(liveDayKey(date));
}

// the synced-through day, and when it last moved (ms since epoch, missing if it was stored before that was recorded)
export async function getSyncedThrough(): Promise<{ date: string; updatedAt?: number } | null> {
  const { value, metadata } =
    await env.dispatch_kv.getWithMetadata<CheckpointMetadata>(SYNCED_THROUGH_KEY);
  return value ? { date: toIsoDate(value), updatedAt: metadata?.updatedAt } : null;
}

// deletes the published live days up to the aggregated-through day, as the dispatch aggregates use a live day until its
// EMI daily file has been aggregated
export async function pruneLiveDays(aggregatedThrough: string) {
  // every live day is listed before any is deleted, so the deletes don't move the listing's pages
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const listing = await env.dispatch.list({ prefix: LIVE_DAY_PREFIX, cursor });
    keys.push(...listing.objects.map(({ key }) => key));
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);

  for (const key of keys) {
    const keyDate = key.slice(LIVE_DAY_PREFIX.length);
    // the live tail is stored alongside the live days
    if (!/^\d{8}$/.test(keyDate) || toIsoDate(keyDate) > aggregatedThrough) {
      continue;
    }
    if (await env.dispatch.head(emiDailyFileKey(toIsoDate(keyDate)))) {
      console.log(`Deleting ${key}, as its EMI daily file has replaced it`);
      await env.dispatch.delete(key);
    }
  }
}

// the latest day up to which every EMI daily file has what each unit was dispatched to (see backfillDispatched), or null
// before the backfill has checked any
export function getDispatchedThrough(): Promise<string | null> {
  return env.dispatch_kv.get(DISPATCHED_THROUGH_KEY);
}

export async function markDispatchedThrough(date: string) {
  await env.dispatch_kv.put(DISPATCHED_THROUGH_KEY, date);
}
