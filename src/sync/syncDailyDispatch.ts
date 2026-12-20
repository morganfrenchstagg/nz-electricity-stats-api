import { CsvRecordParser } from "../services/csvToJson/csvToJson";
import {
  EmiDailyFile,
  selectFilesToDownload,
} from "../services/dailyDispatchFiles/selectFilesToDownload";
import { queueForReaggregation } from "./syncDispatchAggregates";
import { queueCurtailmentRecalculation } from "./syncCurtailment";
import { EMI_DATASETS_FILES_URL, listEmiDatasetBlobs } from "../clients/emiDatasets";
import {
  EmiDailyFileIntervals,
  getEmiDailyFileWriteTimes,
  getSyncedThrough,
  markSyncedThrough,
  saveEmiDailyFile,
} from "../stores/dispatchDays";
import { toIsoDate } from "../services/nzDateTime";
import { HistoricalDispatchRecord } from "../models/historicalDispatchRecord";

// files are downloaded in parallel batches. each file in progress uses up to ~20MB of memory - 3 at a time
// stays comfortably within the 128MB limit, 4 caused heavy garbage collection with the largest files
const MAX_CONCURRENT_DOWNLOADS = 3;

// stop starting new files after this long, so a long (re-)sync stops cleanly before the 15 minute limit
// for cron triggers, leaving time for the aggregates to run. the rest are picked up by the next run
const TIME_BUDGET_MS = 10 * 60 * 1000;

// each file uses ~0.25s of CPU, so this leaves plenty of headroom within the 5 minute CPU limit
const MAX_FILES_PER_RUN = 500;

const FOLDER = "Datasets/Wholesale/DispatchAndPricing/NodalPricesAndVolumes/";

// where EMI's daily file for a day (e.g. 2026-10-08) is, e.g. .../2026/20261008_DispatchNodalPricesAndVolumes.csv
export function emiDailyFileUrl(date: string): string {
  const digits = date.replace(/-/g, "");
  return `${EMI_DATASETS_FILES_URL}${FOLDER}${digits.slice(0, 4)}/${digits}_DispatchNodalPricesAndVolumes.csv`;
}

// EMI usually republishes a day's file a few days after first publishing it, so each hourly run only checks the last
// couple of weeks' files (EMI keeps a folder for each year, e.g. .../2026/). it occasionally republishes older ones
// (e.g. a month of 2023's files at once, or a single day two months later), so one run a day checks every file
const RECENT_DAYS = 14;
const FULL_CHECK_UTC_HOUR = 12;

export async function syncDailyDispatch() {
  console.log("Syncing daily dispatch");
  const startTime = Date.now();

  const lastSyncDate = (await getSyncedThrough())?.date ?? null;
  console.log("Syncing any files posted since: " + lastSyncDate);

  const after = getDateToCheckAfter(lastSyncDate);
  console.log(after ? "Checking files for dates after " + after : "Checking every file");
  const [emiFiles, storedWriteTimes] = await Promise.all([
    getListOfEmiFiles(after),
    getEmiDailyFileWriteTimes(after),
  ]);

  const filesToDownload = selectFilesToDownload(emiFiles, lastSyncDate, storedWriteTimes);

  const republished = filesToDownload.filter((file) => lastSyncDate && file.date <= lastSyncDate);
  if (republished.length > 0) {
    console.log(
      "Re-downloading files that are missing or have been republished: " +
        republished.map((file) => file.date).join(", "),
    );
  }

  if (filesToDownload.length === 0) {
    console.log("No new files to download");
    return;
  }

  let checkpoint = lastSyncDate;

  for (let i = 0; i < filesToDownload.length; i += MAX_CONCURRENT_DOWNLOADS) {
    if (i >= MAX_FILES_PER_RUN || Date.now() - startTime > TIME_BUDGET_MS) {
      console.log(`Stopping for this run, ${filesToDownload.length - i} file(s) left to sync`);
      break;
    }

    const batch = filesToDownload.slice(i, i + MAX_CONCURRENT_DOWNLOADS);

    await Promise.all(
      batch.map(async (file) => {
        await saveEmiDailyFile(file.date, await downloadFileAndParse(file.url));
      }),
    );

    await queueForReaggregation(batch.map((file) => file.date));
    await queueCurtailmentRecalculation(batch.map((file) => file.date));

    // republished files are older than the checkpoint, so only move it forward
    const lastDate = batch[batch.length - 1]!.date;
    if (!checkpoint || lastDate > checkpoint) {
      checkpoint = lastDate;
      await markSyncedThrough(checkpoint);
    }

    console.log("Synced " + batch.map((file) => file.date).join(", "));
  }

  console.log("Finished syncing daily dispatch");
}

// the columns of an EMI daily file that are used
type EmiDailyFileRow = {
  IntervalDateTime: string;
  PointOfConnectionCode: string;
  UnitCode: string;
  LoadMegawatts: string;
  GenerationMegawatts: string;
  InitialMegawatts: string;
  DollarsPerMegawattHour: string;
};

// a unit's generation is its initial MW (what it was generating at the start of the interval), rather than what it was
// dispatched to generate by the end of it. that's kept too when it differs, for the curtailment (see curtailment.ts)
function toUnitRecord(item: EmiDailyFileRow): HistoricalDispatchRecord {
  const record: HistoricalDispatchRecord = {
    p: `${item.PointOfConnectionCode} ${item.UnitCode}`,
    l: +item.LoadMegawatts,
    g: +item.InitialMegawatts,
    c: +item.DollarsPerMegawattHour,
    m: +item.InitialMegawatts === +item.GenerationMegawatts,
  };
  if (!record.m) {
    record.d = +item.GenerationMegawatts;
  }
  return record;
}

export async function downloadFileAndParse(url: string): Promise<EmiDailyFileIntervals> {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download ${url}: ${response.status}`);
  }

  const out: EmiDailyFileIntervals = {};

  // rows are converted as the file downloads, rather than holding the whole file in memory
  const parser = new CsvRecordParser((record) => {
    const item = record as EmiDailyFileRow;
    const time = item.IntervalDateTime.split(".")[0]!;
    (out[time] ??= []).push(
      item.UnitCode == "N/A"
        ? // a load node's initial MW is its load, so its generation (always 0) is kept as it is
          {
            p: item.PointOfConnectionCode,
            l: +item.LoadMegawatts,
            g: +item.GenerationMegawatts,
            c: +item.DollarsPerMegawattHour,
          }
        : toUnitRecord(item),
    );
  });

  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    parser.write(decoder.decode(chunk, { stream: true }));
  }
  parser.write(decoder.decode());
  parser.end();

  return out;
}

// the date (e.g. 2026-10-08) whose later files are checked: the last few weeks' (or every one since the last sync, when
// it's further behind), or undefined to check every file
function getDateToCheckAfter(lastSyncDate: string | null): string | undefined {
  if (!lastSyncDate || new Date().getUTCHours() === FULL_CHECK_UTC_HOUR) {
    return undefined;
  }
  const recent = new Date(Date.now() - (RECENT_DAYS + 1) * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  return lastSyncDate < recent ? lastSyncDate : recent;
}

// EMI's files for dates after the given one (or all of them), from the folders of the years they're in
async function getListOfEmiFiles(after: string | undefined): Promise<EmiDailyFile[]> {
  const folders = after
    ? getYearsSince(+after.slice(0, 4)).map((year) => `${FOLDER}${year}/`)
    : [FOLDER];
  const blobs = (await Promise.all(folders.map(listEmiDatasetBlobs))).flat();

  return blobs
    .filter((blob) => blob.name.endsWith("DispatchNodalPricesAndVolumes.csv"))
    .map((blob) => ({
      // e.g. .../2026/20261008_DispatchNodalPricesAndVolumes.csv
      date: toIsoDate(blob.name.split("/").slice(-1)[0]!.split("_")[0]!),
      url: blob.url,
      lastModified: blob.lastModified,
    }))
    .filter((file) => !after || file.date > after);
}

// a day's file is published the day after it, so the current year's folder is the latest one with files
function getYearsSince(year: number): number[] {
  return Array.from({ length: new Date().getUTCFullYear() - year + 1 }, (_, i) => year + i);
}
