import { beforeEach, describe, expect, it, vi } from "vitest";

import { syncPotentials } from "./syncPotentials";
import { EMI_DATASETS_FILES_URL } from "../clients/emiDatasets";
import { saveEmiDailyFile } from "../stores/dispatchDays";
import { readPotentials } from "../stores/potentials";
import { periodFile, zip } from "../testing/caseFiles";
import { mockFetch } from "../testing/fetchMock";
import { EMI_DATASETS_LISTING_URL, emiBlobListing } from "../testing/fixtures";

const TUR = "LTN2201 TUR0";
const FOLDER = "Datasets/Wholesale/DispatchAndPricing/CaseFiles/RTD/2026/";

// filler is how much (in bytes, roughly) is after what's needed from it
type CaseFile = { interval: string; potential: number; filler?: number } | "broken" | "unavailable";

// EMI's case files, by their folder and name (e.g. 20261220/MSS_1), which only answers requests for part of one
async function mockCaseFiles(files: Record<string, CaseFile>, lastModified?: string) {
  const blobs = new Map<string, Uint8Array<ArrayBuffer> | null>();
  for (const [path, file] of Object.entries(files)) {
    const contents =
      file === "unavailable"
        ? null
        : file === "broken"
          ? new Uint8Array(100)
          : await zip({
              "MSS.SPDSOLVED": "solved",
              "MSS.PERIOD": periodFile(file.interval, { [TUR]: file.potential }),
              "MSS.TRADERSOLVED": incompressible(file.filler ?? 0),
            });
    blobs.set(`${FOLDER}${path}_0X.ZIP`, contents);
  }

  return mockFetch({
    [EMI_DATASETS_LISTING_URL]: (request) => {
      const prefix = new URL(request.url).searchParams.get("prefix")!;
      return emiBlobListing(
        [...blobs]
          .filter(([name]) => name.startsWith(prefix))
          .map(([name, contents]) => ({ name, lastModified, size: contents?.length ?? 100 })),
      );
    },
    [EMI_DATASETS_FILES_URL]: (request) => {
      const contents = blobs.get(request.url.slice(EMI_DATASETS_FILES_URL.length));
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("Range")!)!;
      return contents
        ? new Response(contents.slice(+range[1]!, +range[2]! + 1), { status: 206 })
        : new Response("", { status: 503 });
    },
  });
}

function incompressible(length: number): string {
  return Array.from({ length }, () => String.fromCharCode(Math.random() * 128)).join("");
}

const downloadsOf = (requests: Request[]) =>
  requests.filter((request) => request.url.startsWith(EMI_DATASETS_FILES_URL));

describe("syncPotentials", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-12-22T00:00:00Z") });
  });

  it("saves the potentials of each day with an EMI daily file since curtailment starts, latest first", async () => {
    await saveEmiDailyFile("2023-07-31", {});
    await saveEmiDailyFile("2026-12-20", {});
    await saveEmiDailyFile("2026-12-21", {});
    const requests = await mockCaseFiles({
      "20261220/MSS_1": { interval: "20-DEC-2026 08:45", potential: 178.8 },
      "20261220/MSS_2": { interval: "20-DEC-2026 08:50", potential: 178.9 },
      "20261221/MSS_3": { interval: "21-DEC-2026 08:45", potential: 174.4 },
    });

    await syncPotentials();

    expect(await readPotentials("2026-12-20")).toEqual({
      "2026-12-20T08:45:00": { [TUR]: 178.8 },
      "2026-12-20T08:50:00": { [TUR]: 178.9 },
    });
    expect(await readPotentials("2026-12-21")).toEqual({
      "2026-12-21T08:45:00": { [TUR]: 174.4 },
    });
    expect(await readPotentials("2023-07-31")).toBeNull();
    expect(downloadsOf(requests)[0]!.url).toContain("20261221");
  });

  it("downloads the end of a case file, and more of it only when what's needed is before that", async () => {
    await saveEmiDailyFile("2026-12-20", {});
    const requests = await mockCaseFiles({
      "20261220/MSS_1": { interval: "20-DEC-2026 08:45", potential: 178.8, filler: 60_000 },
      "20261220/MSS_2": { interval: "20-DEC-2026 08:50", potential: 178.9, filler: 120_000 },
    });

    await syncPotentials();

    expect(await readPotentials("2026-12-20")).toEqual({
      "2026-12-20T08:45:00": { [TUR]: 178.8 },
      "2026-12-20T08:50:00": { [TUR]: 178.9 },
    });
    const downloads = downloadsOf(requests).map((request) => request.url);
    expect(downloads.filter((url) => url.includes("MSS_1"))).toHaveLength(1);
    expect(downloads.filter((url) => url.includes("MSS_2"))).toHaveLength(2);
  });

  it("uses an interval's last run, and leaves out the next day's runs in the day's folder", async () => {
    await saveEmiDailyFile("2026-10-29", {});
    await mockCaseFiles({
      "20261029/MSS_281012026101100849": { interval: "29-OCT-2026 00:00", potential: 100 },
      "20261029/MSS_281012026101100850": { interval: "29-OCT-2026 00:00", potential: 101 },
      "20261029/MSS_291012026101100346": { interval: "30-OCT-2026 00:00", potential: 200 },
    });

    await syncPotentials();

    expect(await readPotentials("2026-10-29")).toEqual({ "2026-10-29T00:00:00": { [TUR]: 101 } });
  });

  it("only reads a day again once its EMI daily file has been replaced", async () => {
    await saveEmiDailyFile("2026-12-20", {});
    const files = { "20261220/MSS_1": { interval: "20-DEC-2026 08:45", potential: 178.8 } };
    await mockCaseFiles(files);
    await syncPotentials();

    vi.setSystemTime(Date.parse("2026-12-22T01:00:00Z"));
    const unchanged = await mockCaseFiles(files);
    await syncPotentials();
    expect(unchanged).toEqual([]);

    await saveEmiDailyFile("2026-12-20", {});
    vi.setSystemTime(Date.parse("2026-12-22T02:00:00Z"));
    files["20261220/MSS_1"].potential = 150;
    await mockCaseFiles(files);
    await syncPotentials();
    expect(await readPotentials("2026-12-20")).toEqual({ "2026-12-20T08:45:00": { [TUR]: 150 } });
  });

  it("waits for EMI to upload a day's case files", async () => {
    await saveEmiDailyFile("2026-12-20", {});
    await saveEmiDailyFile("2026-12-21", {});
    const requests = await mockCaseFiles(
      { "20261220/MSS_1": { interval: "20-DEC-2026 08:45", potential: 178.8 } },
      "Mon, 21 Dec 2026 23:45:00 GMT",
    );

    await syncPotentials();
    // the 20th's were uploaded 15 minutes ago, and there are none for the 21st
    expect(downloadsOf(requests)).toEqual([]);
    expect(await readPotentials("2026-12-20")).toBeNull();

    vi.setSystemTime(Date.parse("2026-12-22T01:00:00Z"));
    await syncPotentials();
    expect(await readPotentials("2026-12-20")).not.toBeNull();
    expect(await readPotentials("2026-12-21")).toBeNull();
  });

  it("skips a case file it can't read, but leaves a day it can't download, or read any of, for the next run", async () => {
    await saveEmiDailyFile("2026-12-18", {});
    await saveEmiDailyFile("2026-12-19", {});
    await saveEmiDailyFile("2026-12-20", {});
    await mockCaseFiles({
      "20261218/MSS_1": { interval: "18-DEC-2026 08:45", potential: 100 },
      "20261218/MSS_2": "broken",
      "20261219/MSS_1": "broken",
      "20261220/MSS_1": { interval: "20-DEC-2026 08:45", potential: 178.8 },
      "20261220/MSS_2": "unavailable",
    });

    await syncPotentials();

    expect(await readPotentials("2026-12-18")).toEqual({ "2026-12-18T08:45:00": { [TUR]: 100 } });
    expect(await readPotentials("2026-12-19")).toBeNull();
    expect(await readPotentials("2026-12-20")).toBeNull();
  });
});
