import { HistoricalDispatchRecord } from "../models/historicalDispatchRecord";
import {
  getDispatchedThrough,
  listEmiDailyFiles,
  markDispatchedThrough,
  readEmiDailyFile,
  saveEmiDailyFile,
} from "../stores/dispatchDays";
import { addDays } from "../services/nzDateTime";
import { CURTAILMENT_START } from "../stores/curtailment";
import { downloadFileAndParse, emiDailyFileUrl } from "./syncDailyDispatch";
import { queueForReaggregation } from "./syncDispatchAggregates";

// like the daily dispatch sync, files are downloaded 3 at a time, new ones stop being started after 10 minutes (before
// the 15 minute limit for cron triggers), and a run downloads at most 500 (~0.25s of CPU each). the backfill is ~1,250
// files of ~11MB, so it takes a few runs
const MAX_CONCURRENT_DOWNLOADS = 3;
const TIME_BUDGET_MS = 10 * 60 * 1000;
const MAX_FILES_PER_RUN = 500;

/**
 * Downloads EMI's daily files again for the days stored before the daily dispatch sync kept what each unit was
 * dispatched to (see HistoricalDispatchRecord's d), back to the first day of curtailment. Only the days missing it are
 * downloaded, so once it's caught up a run only reads the days synced since, and moves on.
 */
export async function backfillDispatched() {
  console.log("Backfilling dispatched generation");
  const startTime = Date.now();

  let checkpoint = (await getDispatchedThrough()) ?? addDays(CURTAILMENT_START, -1);
  const listing = await listEmiDailyFiles(checkpoint, MAX_FILES_PER_RUN);
  if (!listing || listing.dates.length === 0) {
    console.log("No new days to check for dispatched generation");
    return;
  }

  for (let i = 0; i < listing.dates.length; i += MAX_CONCURRENT_DOWNLOADS) {
    if (Date.now() - startTime > TIME_BUDGET_MS) {
      console.log(`Stopping for this run, ${listing.dates.length - i} day(s) left to check`);
      return;
    }

    const batch = listing.dates.slice(i, i + MAX_CONCURRENT_DOWNLOADS);
    const downloaded = (
      await Promise.all(
        batch.map(async (date) => {
          const file = await readEmiDailyFile(date);
          if (!file || hasDispatched(Object.values(file).flat())) {
            return null;
          }
          await saveEmiDailyFile(date, await downloadFileAndParse(emiDailyFileUrl(date)));
          return date;
        }),
      )
    ).filter((date) => date !== null);

    if (downloaded.length > 0) {
      // EMI may have republished them since they were synced
      await queueForReaggregation(downloaded);
      console.log("Backfilled dispatched generation for " + downloaded.join(", "));
    }

    checkpoint = batch[batch.length - 1]!;
    await markDispatchedThrough(checkpoint);
  }

  console.log("Checked dispatched generation through " + checkpoint);
}

// whether every unit dispatched to something other than its initial MW has it. units in files written before 25
// October 2026 have neither m nor their initial MW (g was what they were dispatched to), so those are downloaded too.
// load nodes (a point of connection without a unit code) never have either
function hasDispatched(records: HistoricalDispatchRecord[]): boolean {
  return records.every(
    (record) =>
      !record.p.includes(" ") || (record.m !== undefined && (record.m || record.d !== undefined)),
  );
}
