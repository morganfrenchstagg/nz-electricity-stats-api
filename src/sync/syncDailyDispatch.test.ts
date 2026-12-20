import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { syncDailyDispatch } from "./syncDailyDispatch";
import { mockFetch, streamedResponse } from "../testing/fetchMock";
import {
  downloadedDates,
  EMI_DATASETS_FILES_URL,
  EMI_DATASETS_LISTING_URL,
  EMI_DISPATCH_FOLDER as FOLDER,
  EMI_DISPATCH_HEADER as HEADER,
  emiBlobListing,
  emiDispatchBlobName as blobName,
  emiDispatchRow as row,
  mockEmiDispatchFiles as mockEmi,
} from "../testing/fixtures";
import {
  getSyncedThrough,
  markSyncedThrough,
  readEmiDailyFile,
  saveEmiDailyFile,
} from "../stores/dispatchDays";

// the folders listed, e.g. 2026/ for .../NodalPricesAndVolumes/2026/
const listedFolders = (requests: Request[]) =>
  requests
    .filter((request) => request.url.startsWith(EMI_DATASETS_LISTING_URL))
    .map((request) => new URL(request.url).searchParams.get("prefix")!.slice(FOLDER.length));

describe("syncDailyDispatch", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-14T02:00:00Z"));
  });

  it("stores each daily file as dispatch records grouped by interval", async () => {
    const requests = mockEmi(
      [
        { date: "20261011" },
        {
          date: "20261012",
          rows: [
            row("2026-10-12T00:00", "ATI2201", "ATI0", 120.5, 0, 50),
            row("2026-10-12T00:00", "ALB0331", "N/A", 130, 20, 0),
            row("2026-10-12T00:05", "ATI2201", "ATI0", 118, 0, 52),
          ],
        },
      ],
      { otherBlobs: [{ name: `${FOLDER}README.txt` }] },
    );

    await syncDailyDispatch();

    expect(downloadedDates(requests)).toEqual(["20261011", "20261012"]);
    expect(await readEmiDailyFile("2026-10-12")).toEqual({
      "2026-10-12T00:00:00": [
        { p: "ATI2201 ATI0", l: 0, g: 50, c: 120.5, m: true },
        { p: "ALB0331", l: 20, g: 0, c: 130 },
      ],
      "2026-10-12T00:05:00": [{ p: "ATI2201 ATI0", l: 0, g: 52, c: 118, m: true }],
    });
    expect(await readEmiDailyFile("2026-10-11")).not.toBeNull();
    // records when it last got new data, for the stale data check
    expect(await getSyncedThrough()).toEqual({ date: "2026-10-12", updatedAt: Date.now() });
  });

  it("uses each unit's initial MW as its generation, keeping what it was dispatched to when that differs", async () => {
    mockEmi([
      {
        date: "20261012",
        rows: [
          row("2026-10-12T00:00", "ATI2201", "ATI0", 100, 0, 15.829, 0),
          row("2026-10-12T00:00", "BEN2202", "BEN0", 100, 0, 67.4, 240.389),
          // matching values can be written to different decimal places
          "2026-10-12,1,2026-10-12T00:00:00.000+13:00,BPE0331,TWF0,100,0,14.12,14.120",
          row("2026-10-12T00:00", "MHO0331", "MHO0", 100, 0, -0.3, 0),
          // a battery charging is load, with no initial or dispatched generation
          row("2026-10-12T00:00", "HLY0331", "RHO99", 100, 1.6, 0, 0),
          // a load node's initial MW is its load, not generation
          row("2026-10-12T00:00", "ALB0331", "N/A", 100, 60.933, 62.1, 0),
        ],
      },
    ]);

    await syncDailyDispatch();

    expect(await readEmiDailyFile("2026-10-12")).toEqual({
      "2026-10-12T00:00:00": [
        { p: "ATI2201 ATI0", l: 0, g: 15.829, c: 100, m: false, d: 0 },
        { p: "BEN2202 BEN0", l: 0, g: 67.4, c: 100, m: false, d: 240.389 },
        { p: "BPE0331 TWF0", l: 0, g: 14.12, c: 100, m: true },
        { p: "MHO0331 MHO0", l: 0, g: -0.3, c: 100, m: false, d: 0 },
        { p: "HLY0331 RHO99", l: 1.6, g: 0, c: 100, m: true },
        { p: "ALB0331", l: 60.933, g: 0, c: 100 },
      ],
    });
  });

  it("only downloads files published since the last sync", async () => {
    await saveEmiDailyFile("2026-10-11", {});
    await markSyncedThrough("2026-10-11");
    const requests = mockEmi([
      { date: "20261011", lastModified: "Mon, 12 Oct 2026 01:00:00 GMT" },
      { date: "20261012", lastModified: "Tue, 13 Oct 2026 01:00:00 GMT" },
    ]);

    await syncDailyDispatch();

    expect(downloadedDates(requests)).toEqual(["20261012"]);
    expect((await getSyncedThrough())?.date).toBe("2026-10-12");
  });

  it("does nothing when there are no new files", async () => {
    await saveEmiDailyFile("2026-10-12", {});
    await markSyncedThrough("2026-10-12");
    const requests = mockEmi([{ date: "20261012", lastModified: "Tue, 13 Oct 2026 01:00:00 GMT" }]);

    await syncDailyDispatch();

    expect(downloadedDates(requests)).toEqual([]);
    expect(await readEmiDailyFile("2026-10-12")).toEqual({});
  });

  it("re-downloads files EMI has republished, queueing them for re-aggregation and curtailment without moving the checkpoint backwards", async () => {
    vi.setSystemTime(new Date("2026-10-13T00:00:00Z"));
    await saveEmiDailyFile("2026-10-11", {});
    await saveEmiDailyFile("2026-10-12", {});
    await markSyncedThrough("2026-10-12");
    await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-12");
    await env.dispatch_kv.put("latestCurtailmentDate", "2026-10-12");
    vi.setSystemTime(new Date("2026-10-14T02:00:00Z"));

    const requests = mockEmi([
      { date: "20261011", lastModified: "Wed, 14 Oct 2026 01:00:00 GMT" },
      { date: "20261012", lastModified: "Mon, 12 Oct 2026 01:00:00 GMT" },
    ]);

    await syncDailyDispatch();

    expect(downloadedDates(requests)).toEqual(["20261011"]);
    expect(await readEmiDailyFile("2026-10-11")).toHaveProperty("2026-10-11T00:00:00");
    expect((await getSyncedThrough())?.date).toBe("2026-10-12");
    expect(await env.dispatch_kv.get("dispatchDatesToReaggregate")).toBe(
      JSON.stringify(["2026-10-11"]),
    );
    expect(await env.dispatch_kv.get("curtailmentDatesToRecalculate")).toBe(
      JSON.stringify(["2026-10-11"]),
    );
  });

  describe("checking for republished files", () => {
    // stored before EMI republished them on 14 October
    async function storeFiles(dates: string[]) {
      vi.setSystemTime(new Date("2026-10-13T00:00:00Z"));
      for (const date of dates) {
        await saveEmiDailyFile(date, {});
      }
      await markSyncedThrough(dates.at(-1)!);
    }

    it("only checks the last two weeks' files each hour, from the current year's folder", async () => {
      await storeFiles(["2026-09-01", "2026-09-29", "2026-10-11"]);
      vi.setSystemTime(new Date("2026-10-14T02:00:00Z"));
      const requests = mockEmi([
        { date: "20250901", lastModified: "Wed, 14 Oct 2026 01:00:00 GMT" },
        { date: "20260901", lastModified: "Wed, 14 Oct 2026 01:00:00 GMT" },
        { date: "20260929", lastModified: "Wed, 14 Oct 2026 01:00:00 GMT" },
        { date: "20260930", lastModified: "Wed, 14 Oct 2026 01:00:00 GMT" },
        { date: "20261011", lastModified: "Wed, 14 Oct 2026 01:00:00 GMT" },
      ]);

      await syncDailyDispatch();

      expect(listedFolders(requests)).toEqual(["2026/"]);
      // 1 September was republished too, but it's older than two weeks. 30 September is missing, so it's downloaded again too
      expect(downloadedDates(requests)).toEqual(["20260930", "20261011"]);
    });

    it("checks every file once a day", async () => {
      await storeFiles(["2026-09-01", "2026-10-11"]);
      vi.setSystemTime(new Date("2026-10-14T12:02:00Z"));
      const requests = mockEmi([
        { date: "20260901", lastModified: "Wed, 14 Oct 2026 01:00:00 GMT" },
        { date: "20261011", lastModified: "Wed, 14 Oct 2026 01:00:00 GMT" },
      ]);

      await syncDailyDispatch();

      expect(listedFolders(requests)).toEqual([""]);
      expect(downloadedDates(requests)).toEqual(["20260901", "20261011"]);
    });

    it("lists the previous year's folder too while the last two weeks span the new year", async () => {
      await markSyncedThrough("2027-01-03");
      vi.setSystemTime(new Date("2027-01-05T02:00:00Z"));
      const requests = mockEmi([{ date: "20261225" }, { date: "20270104" }]);

      await syncDailyDispatch();

      expect(listedFolders(requests)).toEqual(["2026/", "2027/"]);
      expect(downloadedDates(requests)).toEqual(["20261225", "20270104"]);
    });

    it("lists every year since the last sync when it's further behind", async () => {
      await markSyncedThrough("2025-06-01");
      const requests = mockEmi([{ date: "20250601" }, { date: "20250602" }, { date: "20261012" }]);

      await syncDailyDispatch();

      expect(listedFolders(requests)).toEqual(["2025/", "2026/"]);
      expect(downloadedDates(requests)).toEqual(["20250602", "20261012"]);
    });
  });

  it("follows the listing across pages", async () => {
    const requests = mockFetch({
      [EMI_DATASETS_LISTING_URL]: (request) =>
        new URL(request.url).searchParams.get("marker") === "page-2"
          ? emiBlobListing([{ name: blobName("20261012") }])
          : emiBlobListing([{ name: blobName("20261011") }], "page-2"),
      [EMI_DATASETS_FILES_URL]: () =>
        streamedResponse(`${HEADER}\r\n${row("2026-10-11T00:00", "ATI2201", "ATI0", 100, 0, 50)}`),
    });

    await syncDailyDispatch();

    const listings = requests.filter((request) => request.url.startsWith(EMI_DATASETS_LISTING_URL));
    expect(listings.map((request) => new URL(request.url).searchParams.get("prefix"))).toEqual([
      FOLDER,
      FOLDER,
    ]);
    expect(downloadedDates(requests)).toEqual(["20261011", "20261012"]);
  });

  it("stops starting new downloads once the time budget is used up, and carries on in the next run", async () => {
    const dates = ["20261008", "20261009", "20261010", "20261011", "20261012"];
    let isFirstDownload = true;
    const requests = mockEmi(
      dates.map((date) => ({ date })),
      {
        onDownload: () => {
          // the first download takes longer than the whole time budget
          if (isFirstDownload) {
            isFirstDownload = false;
            vi.setSystemTime(Date.now() + 11 * 60 * 1000);
          }
        },
      },
    );

    await syncDailyDispatch();

    // the rest of the batch of 3 is finished before stopping
    expect(downloadedDates(requests)).toEqual(["20261008", "20261009", "20261010"]);
    expect(await readEmiDailyFile("2026-10-11")).toBeNull();
    expect((await getSyncedThrough())?.date).toBe("2026-10-10");

    await syncDailyDispatch();

    expect(downloadedDates(requests)).toEqual(dates);
    expect((await getSyncedThrough())?.date).toBe("2026-10-12");
  });

  it("doesn't move the checkpoint past a file that failed to download", async () => {
    mockEmi([{ date: "20261011" }, { date: "20261012", status: 500 }]);

    await expect(syncDailyDispatch()).rejects.toThrow("Failed to download");

    expect(await getSyncedThrough()).toBeNull();
  });
});
