import { env } from "cloudflare:workers";
import { CheckpointMetadata } from "../models/checkpointMetadata";
import {
  calculateCurtailment,
  CurtailmentDay,
  DayFogp,
  DayOffers,
} from "../services/curtailment/curtailment";
import { addDays, toIsoDate } from "../services/nzDateTime";
import {
  CURTAILMENT_START,
  CURTAILMENT_THROUGH_KEY,
  getCurtailmentThrough,
  getCurtailmentWriteTimes,
  saveCurtailmentDays,
} from "../stores/curtailment";
import { getDispatchedThrough, readEmiDailyFile } from "../stores/dispatchDays";
import { getPotentialsWriteTimes, readPotentials } from "../stores/potentials";
import { FOGP_BACKFILLED_THROUGH_KEY } from "./backfillFogp";

// days whose dispatch EMI republished, to calculate again once the checkpoint has passed them
const DATES_TO_RECALCULATE_KEY = "curtailmentDatesToRecalculate";

// each day reads its EMI daily file (a few MB) and offers (~50ms of CPU in all), so a run does at most 300 days, and
// stops starting new ones after 10 minutes, before the 15 minute limit for cron triggers. days are calculated one at a
// time, as each daily file is tens of MB once parsed (the daily sync only has 3 in memory at once), and saved in batches
const MAX_DAYS_PER_RUN = 300;
const SAVE_EVERY = 10;
const TIME_BUDGET_MS = 10 * 60 * 1000;

/**
 * Called by the daily dispatch sync when it rewrites EMI daily files. Every one is queued, not just the days already
 * calculated: a run can be part way through calculating a day from its old file as it's rewritten, before the
 * checkpoint has passed it. A queued day is only calculated again once the checkpoint has passed it.
 */
export async function queueCurtailmentRecalculation(dates: string[]) {
  const fromStart = dates.filter((date) => CURTAILMENT_START <= date);
  if (fromStart.length === 0) {
    return;
  }

  const queued = await getDatesToRecalculate();
  await env.dispatch_kv.put(
    DATES_TO_RECALCULATE_KEY,
    JSON.stringify([...new Set([...queued, ...fromStart])].sort()),
  );
}

/**
 * Calculates each day's curtailment (see calculateCurtailment), once it has its EMI daily file with what each unit was
 * dispatched to (see backfillDispatched), its offers and its FOGP (see backfillFogp), and again for the days whose
 * dispatch EMI republished, or whose potentials (see syncPotentials) have been saved since.
 */
export async function syncCurtailment() {
  console.log("Syncing curtailment");
  const startTime = Date.now();

  const [checkpoint, dispatchedThrough, offersThrough, fogpThrough, queued] = await Promise.all([
    getCurtailmentThrough(),
    getDispatchedThrough(),
    env.dispatch_kv.get("latestSyncedOffers"),
    env.dispatch_kv.get(FOGP_BACKFILLED_THROUGH_KEY),
    getDatesToRecalculate(),
  ]);
  if (!dispatchedThrough || !offersThrough || !fogpThrough) {
    console.log(
      "The dispatch, offers or FOGP haven't been synced far enough for any curtailment yet",
    );
    return;
  }

  const readyThrough = [
    dispatchedThrough,
    toIsoDate(offersThrough),
    toIsoDate(fogpThrough),
  ].sort()[0]!;
  const recalculations = [
    ...new Set([
      ...queued.filter((date) => checkpoint && date <= checkpoint),
      ...(await getDatesWithNewPotentials()),
    ]),
  ];
  const newDates = daysBetween(
    checkpoint ? addDays(checkpoint, 1) : CURTAILMENT_START,
    readyThrough,
  );
  const dates = [...recalculations, ...newDates].slice(0, MAX_DAYS_PER_RUN);
  if (dates.length === 0) {
    console.log("No new days to calculate curtailment for");
    return;
  }

  for (let i = 0; i < dates.length; i += SAVE_EVERY) {
    if (Date.now() - startTime > TIME_BUDGET_MS) {
      console.log(`Stopping for this run, ${dates.length - i} day(s) left to calculate`);
      break;
    }

    const batch = dates.slice(i, i + SAVE_EVERY);
    const days: CurtailmentDay[] = [];
    for (const date of batch) {
      const day = await calculateDay(date);
      if (day) {
        days.push(day);
      }
    }
    await saveCurtailmentDays(days);

    const recalculated = batch.filter((date) => recalculations.includes(date));
    if (recalculated.length > 0) {
      await removeFromQueue(recalculated);
    }

    const latestNew = batch.filter((date) => !recalculations.includes(date)).at(-1);
    if (latestNew) {
      const metadata: CheckpointMetadata = { updatedAt: Date.now() };
      await env.dispatch_kv.put(CURTAILMENT_THROUGH_KEY, latestNew, { metadata });
    }

    console.log("Calculated curtailment for " + batch.join(", "));
  }

  console.log("Finished syncing curtailment");
}

// null when the day is missing its dispatch, offers or forecasts, e.g. EMI didn't publish one of them
async function calculateDay(date: string): Promise<CurtailmentDay | null> {
  const key = date.replace(/-/g, "");
  const [intervals, offers, fogp, potentials] = await Promise.all([
    readEmiDailyFile(date),
    env.offers.get("offers-" + key),
    env.offers.get("fogp-" + key),
    readPotentials(date),
  ]);
  if (!intervals || !offers || !fogp) {
    console.log(
      `Not calculating curtailment for ${date}, as its dispatch, offers or FOGP is missing`,
    );
    return null;
  }

  return calculateCurtailment(
    date,
    intervals,
    await offers.json<DayOffers>(),
    await fogp.json<DayFogp>(),
    potentials,
  );
}

// the days calculated before what the market system took units' potential to be was saved for them (see syncPotentials),
// latest first
async function getDatesWithNewPotentials(): Promise<string[]> {
  const [potentialTimes, calculatedTimes] = await Promise.all([
    getPotentialsWriteTimes(),
    getCurtailmentWriteTimes(),
  ]);
  return [...calculatedTimes]
    .filter(([date, calculatedAt]) => calculatedAt < (potentialTimes.get(date) ?? 0))
    .map(([date]) => date)
    .reverse();
}

async function getDatesToRecalculate(): Promise<string[]> {
  const queued = await env.dispatch_kv.get(DATES_TO_RECALCULATE_KEY);
  return queued ? (JSON.parse(queued) as string[]) : [];
}

// read again rather than written from the run's copy, in case the daily sync queued more while it was running
async function removeFromQueue(dates: string[]) {
  const remaining = (await getDatesToRecalculate()).filter((date) => !dates.includes(date));
  await env.dispatch_kv.put(DATES_TO_RECALCULATE_KEY, JSON.stringify(remaining));
}

// every day from first to last, inclusive
function daysBetween(first: string, last: string): string[] {
  const days: string[] = [];
  for (let day = first; day <= last; day = addDays(day, 1)) {
    days.push(day);
  }
  return days;
}
