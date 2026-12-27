import { EmiBlob, listEmiDatasetBlobs } from "../clients/emiDatasets";
import {
  DayPotentials,
  findPeriodFile,
  parsePeriodFile,
  unzipEntry,
} from "../services/curtailment/caseFile";
import { addDays } from "../services/nzDateTime";
import { CURTAILMENT_START } from "../stores/curtailment";
import { getEmiDailyFileWriteTimes } from "../stores/dispatchDays";
import { getPotentialsWriteTimes, savePotentials } from "../stores/potentials";

const FOLDER = "Datasets/Wholesale/DispatchAndPricing/CaseFiles/RTD/";

// a day is ~290 case files, with a request each. a Worker can only have 6 requests waiting at once
const MAX_CONCURRENT_DOWNLOADS = 6;

// a run stops starting new days after 10 minutes, as a day can take a minute or two, and it has to finish before the next
// run (see worker.ts) and the 15 minute limit for cron triggers. it's also at most this many days, to stay within the
// subrequests limit in wrangler.json
const TIME_BUDGET_MS = 10 * 60 * 1000;
const MAX_DAYS_PER_RUN = 40;

// EMI uploads a day's case files together, so while the latest is newer than this it may not have finished
const UPLOAD_SETTLED_MS = 30 * 60 * 1000;

// enough of the end of a case file to have both its directory and its .PERIOD file, which starts ~70KB from the end, so
// each only takes one request
const END_BYTES = 80 * 1024;

/**
 * Saves what the market system took each intermittent unit's potential to be on each day with an EMI daily file, from
 * its case files (see caseFile.ts). The curtailment sync then calculates the day again with it. The latest days are
 * first, so a new day doesn't wait for the backfill.
 *
 * A day is read again once its EMI daily file has been replaced, as EMI replaces its case files along with it. One
 * without case files yet is checked again each run, and in the meantime its curtailment is estimated from its FOGP.
 */
export async function syncPotentials() {
  console.log("Syncing generation potentials");
  const startTime = Date.now();

  const [dispatchTimes, potentialTimes] = await Promise.all([
    getEmiDailyFileWriteTimes(addDays(CURTAILMENT_START, -1)),
    getPotentialsWriteTimes(),
  ]);
  const dates = [...dispatchTimes]
    .filter(([date, writtenAt]) => (potentialTimes.get(date) ?? 0) < writtenAt)
    .map(([date]) => date)
    .sort()
    .reverse();

  for (const [i, date] of dates.entries()) {
    if (i >= MAX_DAYS_PER_RUN || Date.now() - startTime > TIME_BUDGET_MS) {
      console.log(`Stopping for this run, ${dates.length - i} day(s) left to read`);
      return;
    }

    // a day that can't be read is left for the next run, rather than holding up the ones before it
    try {
      const potentials = await downloadPotentials(date);
      if (potentials) {
        await savePotentials(date, potentials);
        console.log("Saved generation potentials for " + date);
      }
    } catch (error) {
      console.error(`Failed to read the case files for ${date}`, error);
    }
  }

  console.log("Finished syncing generation potentials");
}

// null when EMI hasn't finished uploading the day's case files
async function downloadPotentials(date: string): Promise<DayPotentials | null> {
  const digits = date.replace(/-/g, "");
  const blobs = (await listEmiDatasetBlobs(`${FOLDER}${digits.slice(0, 4)}/${digits}/`)).filter(
    (blob) => /\.zip$/i.test(blob.name),
  );
  if (blobs.length === 0) {
    console.log(`There are no case files for ${date} yet`);
    return null;
  }
  if (Date.now() - Math.max(...blobs.map((blob) => blob.lastModified)) < UPLOAD_SETTLED_MS) {
    console.log(`EMI may still be uploading the case files for ${date}`);
    return null;
  }

  const runs: (DayPotentials | null)[] = blobs.map(() => null);
  let next = 0;
  await Promise.all(
    Array.from({ length: MAX_CONCURRENT_DOWNLOADS }, async () => {
      while (next < blobs.length) {
        const index = next++;
        runs[index] = await downloadRun(blobs[index]!);
      }
    }),
  );

  // when RTD was run again for an interval EMI's daily files have the last run, which is the last by name. a folder can
  // have some of the next day's runs too
  const potentials: DayPotentials = {};
  for (const [interval, units] of runs.flatMap((run) => Object.entries(run ?? {}))) {
    if (interval.startsWith(date)) {
      potentials[interval] = units;
    }
  }
  if (Object.keys(potentials).length === 0) {
    throw new Error("None of them have a potential for the day");
  }
  return potentials;
}

// null for a case file that isn't as expected, which leaves its interval to be estimated. a failed request throws
async function downloadRun({ url, name, size }: EmiBlob): Promise<DayPotentials | null> {
  const endOffset = Math.max(0, size - END_BYTES);
  const end = await downloadRange(url, endOffset, size);
  try {
    const { offset, length, compressedSize } = findPeriodFile(end, endOffset);
    const entry =
      offset >= endOffset
        ? end.subarray(offset - endOffset, offset - endOffset + length)
        : await downloadRange(url, offset, Math.min(offset + length, size));
    return parsePeriodFile(await unzipEntry(entry, compressedSize));
  } catch (error) {
    if (error instanceof DownloadError) {
      throw error;
    }
    console.warn(`Skipping ${name}`, error);
    return null;
  }
}

class DownloadError extends Error {}

// the bytes of a file from start up to end
async function downloadRange(
  url: string,
  start: number,
  end: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url, { headers: { Range: `bytes=${start}-${end - 1}` } });
  // 206 is part of the file, rather than all of it
  if (response.status !== 206) {
    throw new DownloadError(`Failed to download part of ${url}: ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}
