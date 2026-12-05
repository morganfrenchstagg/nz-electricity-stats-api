import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  getEmiDailyFileWriteTimes,
  getSyncedThrough,
  listEmiDailyFiles,
  markSyncedThrough,
  pruneLiveDays,
  readDispatchDay,
  readEmiDailyFile,
  readLiveDay,
  saveEmiDailyFile,
  saveLiveInterval,
  saveMeteredDay,
} from "./dispatchDays";
import { rtd } from "../testing/fixtures";
import { saveLiveDay } from "../testing/dispatchDays";

const ATI = "ATI2201 ATI0";

// an EMI daily file with Ātiamuri generating mw at midnight
const emiDailyFile = (date: string, mw = 50) => ({
  [`${date}T00:00:00`]: [{ p: ATI, l: 0, g: mw, c: 100, m: true }],
});

// a metered day with Ātiamuri generating mw in the first trading period
const meteredDay = (date: string, mw = 40) => ({
  [`${date}T00:00:00`]: [{ p: ATI, g: mw, l: 0 }],
});

// the live dispatch to 22:00 on 14 October
const yesterday = {
  series: [ATI, "ALB0331"],
  data: [["2026-10-13T23:55:00", 40, -15]],
  pricing: [["2026-10-13T23:55:00", 100, 105]],
};
const today = {
  series: [ATI, "ALB0331"],
  data: [
    ["2026-10-14T00:00:00", 48, -18],
    ["2026-10-14T22:00:00", 50, -20],
  ],
  pricing: [
    ["2026-10-14T00:00:00", 110, 115],
    ["2026-10-14T22:00:00", 120.5, 130],
  ],
};

// every object in the dispatch bucket, by key
async function storedObjects() {
  const { objects } = await env.dispatch.list();
  return Object.fromEntries(
    await Promise.all(
      objects.map(async ({ key }) => [key, await (await env.dispatch.get(key))!.json()]),
    ),
  );
}

describe("dispatch days", () => {
  beforeEach(() => {
    // 22:01 on 14 October in NZ
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-14T09:01:00Z"));
  });

  // production has about 10,700 objects under these keys, so they can't change without moving them
  describe("where each is stored", () => {
    it("stores EMI daily files, metered days, live days and the live tail in the dispatch bucket", async () => {
      await saveEmiDailyFile("2026-10-12", emiDailyFile("2026-10-12"));
      await saveMeteredDay("1997-08-01", meteredDay("1997-08-01"));
      await saveLiveInterval([rtd(ATI, 50, 0, 120.5)]);

      const liveDay = {
        series: [ATI],
        data: [["2026-10-14T22:00:00", 50]],
        pricing: [["2026-10-14T22:00:00", 120.5]],
      };
      expect(await storedObjects()).toEqual({
        "dispatch-20261012": emiDailyFile("2026-10-12"),
        "metered-19970801": meteredDay("1997-08-01"),
        "live-dispatch-20261014": liveDay,
        "live-dispatch-tail": { date: "2026-10-14", ...liveDay },
      });
    });

    it("stores the synced-through day in KV as YYYYMMDD, with when it moved", async () => {
      await markSyncedThrough("2026-10-12");

      expect(await env.dispatch_kv.getWithMetadata("latestDailySyncDate")).toEqual({
        value: "20261012",
        metadata: { updatedAt: Date.now() },
      });
    });
  });

  describe("readDispatchDay", () => {
    it("is the metered day before 11 September 2020, by trading period and without prices", async () => {
      await saveMeteredDay("1997-08-01", {
        "1997-08-01T00:00:00": [
          { p: ATI, g: 50, l: 0 },
          { p: "ABY0111", g: 0, l: 2.2 },
        ],
        "1997-08-01T00:30:00": [{ p: ATI, g: 0, l: 0.4 }],
      });

      expect(await readDispatchDay("1997-08-01")).toEqual({
        timeseries: {
          series: [ATI, "ABY0111"],
          data: [
            ["1997-08-01T00:00:00", 50, -2.2],
            ["1997-08-01T00:30:00", -0.4, 0],
          ],
          pricing: [
            ["1997-08-01T00:00:00", null, null],
            ["1997-08-01T00:30:00", null, null],
          ],
        },
        source: "meteredDay",
        intervalMinutes: 30,
        latestInterval: "1997-08-01T00:30:00",
      });
    });

    it("is the EMI daily file from 11 September 2020, with nodes missing from an interval at 0MW", async () => {
      await saveEmiDailyFile("2026-10-12", {
        "2026-10-12T00:00:00": [
          { p: ATI, l: 0, g: 50, c: 120.5, m: true },
          { p: "ALB0331", l: 20, g: 0, c: 130 },
        ],
        "2026-10-12T00:05:00": [{ p: ATI, l: 0, g: 52, c: 118, m: true }],
      });
      // the store doesn't stop a metered day being written for it
      await saveMeteredDay("2026-10-12", meteredDay("2026-10-12"));

      expect(await readDispatchDay("2026-10-12")).toEqual({
        timeseries: {
          series: [ATI, "ALB0331"],
          data: [
            ["2026-10-12T00:00:00", 50, -20],
            ["2026-10-12T00:05:00", 52, 0],
          ],
          pricing: [
            ["2026-10-12T00:00:00", 120.5, 130],
            ["2026-10-12T00:05:00", 118, null],
          ],
        },
        source: "emiDailyFile",
        intervalMinutes: 5,
        latestInterval: "2026-10-12T00:05:00",
      });
    });

    it("reads EMI daily files with their numbers as strings, as the ones written before November 2026 have them", async () => {
      await saveEmiDailyFile("2026-10-12", {
        "2026-10-12T00:00:00": [{ p: ATI, l: "1", g: "50", c: "120.5" }],
      });

      expect((await readDispatchDay("2026-10-12"))?.timeseries).toEqual({
        series: [ATI],
        data: [["2026-10-12T00:00:00", 49]],
        pricing: [["2026-10-12T00:00:00", 120.5]],
      });
    });

    it("isn't an EMI daily file before 11 September 2020", async () => {
      await saveEmiDailyFile("2020-09-09", emiDailyFile("2020-09-09"));

      expect(await readDispatchDay("2020-09-09")).toBeNull();
    });

    describe("10 September 2020, when EMI's first daily file only starts at 9:35am", () => {
      beforeEach(async () => {
        await saveEmiDailyFile("2020-09-10", {
          "2020-09-10T09:35:00": [{ p: ATI, l: 0, g: 50, c: 100 }],
        });
      });

      it("is its metered day, like the days before it", async () => {
        await saveMeteredDay("2020-09-10", meteredDay("2020-09-10"));

        expect(await readDispatchDay("2020-09-10")).toMatchObject({
          timeseries: { data: [["2020-09-10T00:00:00", 40]] },
          source: "meteredDay",
          intervalMinutes: 30,
        });
      });

      it("is EMI's partial file until the metered backfill has written the day", async () => {
        expect(await readDispatchDay("2020-09-10")).toMatchObject({
          timeseries: { data: [["2020-09-10T09:35:00", 50]] },
          source: "emiDailyFile",
          intervalMinutes: 5,
        });
      });
    });

    it("is the live day until EMI's daily file is published", async () => {
      await saveLiveDay(yesterday);

      expect(await readDispatchDay("2026-10-13")).toEqual({
        timeseries: yesterday,
        source: "liveDay",
        intervalMinutes: 5,
        latestInterval: "2026-10-13T23:55:00",
      });

      await saveEmiDailyFile("2026-10-13", emiDailyFile("2026-10-13"));

      expect(await readDispatchDay("2026-10-13")).toMatchObject({ source: "emiDailyFile" });
    });

    it("is only ever the live day today, as EMI publishes each day's file the day after", async () => {
      await saveEmiDailyFile("2026-10-14", emiDailyFile("2026-10-14"));

      expect(await readDispatchDay("2026-10-14")).toBeNull();

      await saveLiveDay(today);

      expect(await readDispatchDay("2026-10-14")).toMatchObject({
        timeseries: today,
        source: "liveDay",
      });
    });

    it("is null for a day no source has", async () => {
      expect(await readDispatchDay("1997-08-01")).toBeNull();
      expect(await readDispatchDay("2026-10-13")).toBeNull();
    });

    describe("since", () => {
      it("only keeps the intervals after the time of day, while the latest interval is still the day's", async () => {
        await saveEmiDailyFile("2026-10-12", {
          "2026-10-12T00:00:00": [{ p: ATI, l: 0, g: 50, c: 100 }],
          "2026-10-12T00:05:00": [{ p: ATI, l: 0, g: 52, c: 100 }],
        });

        expect(await readDispatchDay("2026-10-12", "00:00:00")).toMatchObject({
          timeseries: {
            series: [ATI],
            data: [["2026-10-12T00:05:00", 52]],
            pricing: [["2026-10-12T00:05:00", 100]],
          },
          latestInterval: "2026-10-12T00:05:00",
        });
        expect(await readDispatchDay("2026-10-12", "00:05:00")).toMatchObject({
          timeseries: { data: [], pricing: [] },
          latestInterval: "2026-10-12T00:05:00",
        });
      });

      it("answers from the live tail, without reading the whole live day", async () => {
        await saveLiveDay(today);
        const get = vi.spyOn(env.dispatch, "get");

        expect(await readDispatchDay("2026-10-14", "21:55:00")).toEqual({
          timeseries: {
            series: [ATI, "ALB0331"],
            data: [["2026-10-14T22:00:00", 50, -20]],
            pricing: [["2026-10-14T22:00:00", 120.5, 130]],
          },
          source: "liveDay",
          intervalMinutes: 5,
          latestInterval: "2026-10-14T22:00:00",
        });
        expect(get).toHaveBeenCalledTimes(1);
      });

      it("reads the whole live day when since is before the live tail's first interval", async () => {
        // 21:00 to 22:00, of which the tail has the last 12, from 21:05
        const times = Array.from(
          { length: 13 },
          (_, i) => `2026-10-14T${i === 12 ? "22:00" : `21:${String(i * 5).padStart(2, "0")}`}:00`,
        );
        await saveLiveDay({ series: [ATI], data: times.map((time) => [time, 50]) });

        const day = await readDispatchDay("2026-10-14", "20:00:00");

        expect(day?.timeseries.data.map(([time]) => time)).toEqual(times);
      });

      it("reads the whole live day when there's no live tail", async () => {
        await saveLiveDay(today);
        await env.dispatch.delete("live-dispatch-tail");

        const day = await readDispatchDay("2026-10-14", "21:55:00");

        expect(day?.timeseries.data).toEqual([["2026-10-14T22:00:00", 50, -20]]);
      });

      it("reads the whole live day when the live tail is another day's", async () => {
        await saveLiveDay(today);
        // yesterday's interval after today's, so the tail is yesterday's
        await saveLiveDay(yesterday);

        const day = await readDispatchDay("2026-10-14", "21:55:00");

        expect(day?.timeseries.data).toEqual([["2026-10-14T22:00:00", 50, -20]]);
      });
    });
  });

  describe("saveLiveInterval", () => {
    it("adds the interval to its live day, with nodes that are new to the day after the day's others", async () => {
      await saveLiveInterval([rtd("ALB0331", 0, 18, 115, "2026-10-14T21:55:00")]);
      await saveLiveInterval([rtd(ATI, 50, 0, 120.5), rtd("ALB0331", 0, 20, 130)]);

      expect(await readLiveDay("2026-10-14")).toEqual({
        series: ["ALB0331", ATI],
        data: [
          ["2026-10-14T21:55:00", -18, 0],
          ["2026-10-14T22:00:00", -20, 50],
        ],
        pricing: [
          ["2026-10-14T21:55:00", 115, 0],
          ["2026-10-14T22:00:00", 130, 120.5],
        ],
      });
    });

    it("leaves the day before's live day as it was", async () => {
      await saveLiveDay(yesterday);

      await saveLiveInterval([rtd(ATI, 50, 0, 120.5)]);

      expect(await readLiveDay("2026-10-13")).toEqual(yesterday);
    });
  });

  describe("the EMI daily files", () => {
    beforeEach(async () => {
      for (const date of ["2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08"]) {
        await saveEmiDailyFile(date, emiDailyFile(date));
      }
    });

    it("are listed after a day, oldest first and at most limit of them", async () => {
      await markSyncedThrough("2026-10-08");

      expect(await listEmiDailyFiles("2026-10-05", 2)).toEqual({
        dates: ["2026-10-06", "2026-10-07"],
        syncedThrough: "2026-10-08",
      });
      expect((await listEmiDailyFiles(null, 10))?.dates).toEqual([
        "2026-10-05",
        "2026-10-06",
        "2026-10-07",
        "2026-10-08",
      ]);
    });

    it("are never listed past the synced-through day", async () => {
      await markSyncedThrough("2026-10-06");

      expect(await listEmiDailyFiles(null, 10)).toEqual({
        dates: ["2026-10-05", "2026-10-06"],
        syncedThrough: "2026-10-06",
      });
    });

    it("aren't listed before the daily dispatch has been synced", async () => {
      expect(await listEmiDailyFiles(null, 10)).toBeNull();
    });

    it("are read as EMI published them", async () => {
      expect(await readEmiDailyFile("2026-10-05")).toEqual(emiDailyFile("2026-10-05"));
      expect(await readEmiDailyFile("2026-10-09")).toBeNull();
    });

    it("report when each one after a day was written", async () => {
      const written = Date.now();
      vi.setSystemTime(written + 60_000);
      await saveEmiDailyFile("2026-10-08", emiDailyFile("2026-10-08"));

      expect(await getEmiDailyFileWriteTimes("2026-10-06")).toEqual(
        new Map([
          ["2026-10-07", written],
          ["2026-10-08", written + 60_000],
        ]),
      );
      expect([...(await getEmiDailyFileWriteTimes()).keys()]).toEqual([
        "2026-10-05",
        "2026-10-06",
        "2026-10-07",
        "2026-10-08",
      ]);
    });
  });

  describe("the synced-through day", () => {
    it("is null before the daily dispatch has been synced", async () => {
      expect(await getSyncedThrough()).toBeNull();
    });

    it("is the day marked, with when it was marked", async () => {
      await markSyncedThrough("2026-10-12");

      expect(await getSyncedThrough()).toEqual({ date: "2026-10-12", updatedAt: Date.now() });
    });
  });

  describe("pruneLiveDays", () => {
    beforeEach(async () => {
      for (const date of ["2026-10-12", "2026-10-13", "2026-10-14"]) {
        await saveLiveDay({ series: [ATI], data: [[`${date}T00:00:00`, 50]] });
      }
    });

    it("deletes the published live days up to the aggregated-through day", async () => {
      await saveEmiDailyFile("2026-10-12", emiDailyFile("2026-10-12"));
      await saveEmiDailyFile("2026-10-13", emiDailyFile("2026-10-13"));

      await pruneLiveDays("2026-10-12");

      expect(await readLiveDay("2026-10-12")).toBeNull();
      // the 13th is kept until it's been aggregated, as the aggregates use its live day until then
      expect(await readLiveDay("2026-10-13")).not.toBeNull();
      expect(await readLiveDay("2026-10-14")).not.toBeNull();
    });

    it("deletes them from every page of the listing", async () => {
      await saveEmiDailyFile("2026-10-12", emiDailyFile("2026-10-12"));
      await saveEmiDailyFile("2026-10-13", emiDailyFile("2026-10-13"));
      // a page for each object
      const list = env.dispatch.list.bind(env.dispatch);
      vi.spyOn(env.dispatch, "list").mockImplementation((options) =>
        list({ ...options, limit: 1 }),
      );

      await pruneLiveDays("2026-10-13");

      expect(await readLiveDay("2026-10-12")).toBeNull();
      expect(await readLiveDay("2026-10-13")).toBeNull();
      expect(await readLiveDay("2026-10-14")).not.toBeNull();
    });

    it("keeps a live day EMI hasn't published", async () => {
      await pruneLiveDays("2026-10-13");

      expect(await readLiveDay("2026-10-12")).not.toBeNull();
      expect(await readLiveDay("2026-10-13")).not.toBeNull();
    });
  });
});
