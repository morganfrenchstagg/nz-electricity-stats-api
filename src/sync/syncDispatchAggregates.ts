import { env } from "cloudflare:workers";
import { calculateDailyEnergy } from "../services/dispatchAggregation/dispatchAggregation";
import {
  DISPATCH_AGGREGATES_START,
  getSyncedThrough,
  listEmiDailyFiles,
  pruneLiveDays,
  readEmiDailyFile,
} from "../stores/dispatchDays";
import {
  AggregateStore,
  recalculateMonth,
  recalculateWeeks,
  recalculateYear,
} from "./aggregateStore";

export const LATEST_AGGREGATED_DATE_KEY = "latestAggregatedDispatchDate";

// stored alongside the latest aggregated date, so the api can tell when the next day's data is due
export type LatestAggregatedDateMetadata = {
  updatedAt: number; // when new days were last aggregated (ms since epoch)
};
const DATES_TO_REAGGREGATE_KEY = "dispatchDatesToReaggregate";

// caps how much work a single run does, so a backfill is spread over several runs (~50ms of CPU per day)
const MAX_DAYS_PER_RUN = 400;

// called by the daily sync when it rewrites EMI daily files (e.g. EMI republished them), so any of those days that have
// already been aggregated are recalculated on the next run
export async function queueForReaggregation(dates: string[]) {
  const lastAggregatedDate = await env.dispatch_kv.get(LATEST_AGGREGATED_DATE_KEY);
  if (!lastAggregatedDate) {
    return;
  }

  const alreadyAggregated = dates.filter(
    (date) => DISPATCH_AGGREGATES_START <= date && date <= lastAggregatedDate,
  );
  if (alreadyAggregated.length === 0) {
    return;
  }

  const queued = await getDatesToReaggregate();
  await env.dispatch_kv.put(
    DATES_TO_REAGGREGATE_KEY,
    JSON.stringify([...new Set([...queued, ...alreadyAggregated])].sort()),
  );
}

export async function syncDispatchAggregates() {
  console.log("Syncing dispatch aggregates");
  const aggregatedThrough = await aggregateEmiDailyFiles();
  // the aggregates use a live day until its EMI daily file has been aggregated
  if (aggregatedThrough) {
    await pruneLiveDays(aggregatedThrough);
  }
  console.log("Finished syncing dispatch aggregates");
}

// aggregates the EMI daily files the aggregates don't have yet, and the ones queued for re-aggregation. returns the
// aggregated-through day
async function aggregateEmiDailyFiles(): Promise<string | null> {
  const [lastAggregatedDate, syncedThrough, datesToReaggregate] = await Promise.all([
    env.dispatch_kv.get(LATEST_AGGREGATED_DATE_KEY),
    getSyncedThrough(),
    getDatesToReaggregate(),
  ]);
  console.log(
    `Aggregating any EMI daily files after: ${lastAggregatedDate}, up to: ${syncedThrough?.date}, plus ${datesToReaggregate.length} day(s) to recalculate`,
  );

  // only aggregate files the daily sync has finished with, so that if it's re-syncing older files (e.g. after resetting
  // the synced-through day) the aggregates don't get ahead of it and use stale files
  if (!syncedThrough) {
    console.log("Daily dispatch hasn't been synced yet, skipping");
    return lastAggregatedDate;
  }

  const newDates = await listEmiDailyFiles(lastAggregatedDate, MAX_DAYS_PER_RUN);

  // earlier days come from metered generation instead
  const dates = [...new Set([...datesToReaggregate, ...newDates])]
    .filter((date) => date >= DISPATCH_AGGREGATES_START)
    .sort()
    .slice(0, MAX_DAYS_PER_RUN);

  if (dates.length === 0) {
    console.log("No new EMI daily files to aggregate");
    return lastAggregatedDate;
  }

  // process (and checkpoint) a month at a time, so a failed run doesn't lose all of its progress
  const datesByMonth = new Map<string, string[]>();
  for (const date of dates) {
    const month = date.slice(0, 7);
    datesByMonth.set(month, [...(datesByMonth.get(month) || []), date]);
  }

  const store = new AggregateStore();
  let latestAggregatedDate = lastAggregatedDate;
  let remainingToReaggregate = datesToReaggregate;

  for (const [month, monthDates] of datesByMonth) {
    console.log(`Aggregating ${monthDates.length} day(s) in ${month}`);

    for (const date of monthDates) {
      const intervals = await readEmiDailyFile(date);
      if (!intervals) {
        console.warn("EMI daily file disappeared: " + date);
        continue;
      }
      await store.upsert("daily", month, calculateDailyEnergy(date, intervals));
    }

    await recalculateWeeks(store, monthDates);
    await recalculateMonth(store, month);
    await recalculateYear(store, month.slice(0, 4));

    await store.flush();

    // days being recalculated are older than the checkpoint, so only move it forward
    const lastDate = monthDates[monthDates.length - 1];
    if (!latestAggregatedDate || lastDate > latestAggregatedDate) {
      latestAggregatedDate = lastDate;
      const metadata: LatestAggregatedDateMetadata = { updatedAt: Date.now() };
      await env.dispatch_kv.put(LATEST_AGGREGATED_DATE_KEY, latestAggregatedDate, { metadata });
    }
    if (remainingToReaggregate.some((date) => monthDates.includes(date))) {
      remainingToReaggregate = remainingToReaggregate.filter((date) => !monthDates.includes(date));
      await env.dispatch_kv.put(DATES_TO_REAGGREGATE_KEY, JSON.stringify(remainingToReaggregate));
    }
  }

  return latestAggregatedDate;
}

async function getDatesToReaggregate(): Promise<string[]> {
  const queued = await env.dispatch_kv.get(DATES_TO_REAGGREGATE_KEY);
  return queued ? (JSON.parse(queued) as string[]) : [];
}
