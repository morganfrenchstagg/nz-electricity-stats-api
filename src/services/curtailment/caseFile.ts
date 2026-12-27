/**
 * Reads what the market system took each intermittent unit's potential to be from EMI's RTD case files: a zip for each
 * time RTD was run (e.g. MSS_191012026121945088_0X.ZIP), with everything that went into it and came out. Each is about
 * 260KB and there are ~290 a day, so only the end of it is downloaded, which has the one file that's needed (~15KB): its
 * .PERIOD file, with each unit's IGPOTENTIALMW.
 */

// each intermittent unit's potential (MW) in each interval, by the interval's NZ time (e.g. 2026-12-20T08:45:00)
export type DayPotentials = Record<string, Record<string, number>>;

// where a file's entry in a zip starts, how many bytes from there are enough to have all of it, and how many it's
// compressed to, which EMI's zips only have in their directories
export type ZipEntry = { offset: number; length: number; compressedSize: number };

const PERIOD_FILE = ".PERIOD";

// the zip format's records, by what they start with, and how long they are before their names
const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const DIRECTORY_ENTRY_LENGTH = 46;
const LOCAL_HEADER = 0x04034b50;
const LOCAL_HEADER_LENGTH = 30;
const DEFLATED = 8;

// a file's own header can have more in its extra field than its directory entry says, so a little more is read
const EXTRA_FIELD_ALLOWANCE = 128;

// what RTD has as the potential of a unit that isn't intermittent
const NOT_INTERMITTENT = 9999;

const MONTHS = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");

const viewOf = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/**
 * Where a case file's .PERIOD file is, from the end of the zip, which has its directory. endOffset is where in the zip
 * the end starts.
 */
export function findPeriodFile(end: Uint8Array, endOffset: number): ZipEntry {
  const view = viewOf(end);

  let endOfDirectory = end.length - 22;
  while (endOfDirectory >= 0 && view.getUint32(endOfDirectory, true) !== END_OF_DIRECTORY) {
    endOfDirectory--;
  }
  if (endOfDirectory < 0) {
    throw new Error("it isn't a zip");
  }

  let entry = view.getUint32(endOfDirectory + 16, true) - endOffset;
  if (entry < 0) {
    throw new Error("its directory starts before the part of it that was read");
  }
  while (entry < endOfDirectory && view.getUint32(entry, true) === DIRECTORY_ENTRY) {
    const compressedSize = view.getUint32(entry + 20, true);
    const nameLength = view.getUint16(entry + 28, true);
    const extraLength = view.getUint16(entry + 30, true);
    const commentLength = view.getUint16(entry + 32, true);
    const nameStart = entry + DIRECTORY_ENTRY_LENGTH;
    const name = new TextDecoder().decode(end.subarray(nameStart, nameStart + nameLength));
    if (name.endsWith(PERIOD_FILE)) {
      return {
        offset: view.getUint32(entry + 42, true),
        length:
          LOCAL_HEADER_LENGTH + nameLength + extraLength + EXTRA_FIELD_ALLOWANCE + compressedSize,
        compressedSize,
      };
    }
    entry = nameStart + nameLength + extraLength + commentLength;
  }
  throw new Error(`it has no ${PERIOD_FILE} file`);
}

// the text of the file a zip entry's bytes start with (see findPeriodFile)
export async function unzipEntry(
  entry: Uint8Array<ArrayBuffer>,
  compressedSize: number,
): Promise<string> {
  const view = viewOf(entry);
  if (view.getUint32(0, true) !== LOCAL_HEADER || view.getUint16(8, true) !== DEFLATED) {
    throw new Error("its entry isn't a deflated file");
  }
  const start = LOCAL_HEADER_LENGTH + view.getUint16(26, true) + view.getUint16(28, true);
  const end = start + compressedSize;
  if (end > entry.length) {
    throw new Error("its entry is longer than what was read");
  }

  const contents = new Blob([entry.subarray(start, end)]).stream();
  return new Response(contents.pipeThrough(new DecompressionStream("deflate-raw"))).text();
}

/**
 * Each intermittent unit's potential (MW) in a .PERIOD file, which is a CSV of several tables. Each table's columns are
 * in a line starting with I, and its rows in ones starting with D. A run only has one interval, but it's in every row.
 */
export function parsePeriodFile(text: string): DayPotentials {
  const potentials: DayPotentials = {};
  let columns: string[] = [];

  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("I,MSSDATA,TRADERPERIODS,")) {
      columns = line.split(",");
      continue;
    }
    if (!line.startsWith("D,MSSDATA,TRADERPERIODS,")) {
      continue;
    }

    const values = line.split(",");
    const valueOf = (column: string) => values[columns.indexOf(column)]?.trim() ?? "";
    const potential = valueOf("IGPOTENTIALMW");
    // a unit's energy offer, rather than its reserve offers
    if (valueOf("TRADETYPE") !== "ENOF" || potential === "" || +potential === NOT_INTERMITTENT) {
      continue;
    }
    (potentials[toNzTime(valueOf("INTERVAL"))] ??= {})[valueOf("PNODENAME")] = +potential;
  }

  return potentials;
}

// e.g. 20-DEC-2026 08:45 => 2026-12-20T08:45:00
function toNzTime(interval: string): string {
  const match = /^(\d{2})-([A-Z]{3})-(\d{4}) (\d{2}:\d{2})$/.exec(interval);
  const month = match ? MONTHS.indexOf(match[2]!) + 1 : 0;
  if (!match || month === 0) {
    throw new Error(`"${interval}" isn't an interval`);
  }
  return `${match[3]}-${String(month).padStart(2, "0")}-${match[1]}T${match[4]}:00`;
}
