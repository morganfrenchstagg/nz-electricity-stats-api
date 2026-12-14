import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { requestWorker } from "../testing/requestWorker";
import { clearEdgeCache } from "../testing/cloudflareWorkers";
import { DispatchAggregate } from "../models/dispatchAggregate";
import { readLiveDay } from "../stores/dispatchDays";
import { saveLiveDay } from "../testing/dispatchDays";

// the live days read, which are about a MB each, so they're only read when they could have days for the period
vi.mock("../stores/dispatchDays", async (importOriginal) => {
  const store = await importOriginal<typeof import("../stores/dispatchDays")>();
  return { ...store, readLiveDay: vi.fn(store.readLiveDay) };
});

const aggregate = (...froms: string[]): DispatchAggregate => ({
  data: froms.map((from) => ({
    from,
    to: from,
    nodes: {
      "ATI2201 ATI0": { g: 1200, l: 0 },
      "HLY2201 HLY1": { g: 2400, l: 0.5 },
      "HLY2201 HLY5": { g: 9000, l: 0 },
    },
  })),
});

const NO_HVDC = { series: [], data: [] };

// the HVDC's MWh each way, stored as if each direction were a node (see HVDC_AGGREGATE_PREFIX)
const hvdcAggregate = (...froms: string[]): DispatchAggregate => ({
  data: froms.map((from) => ({
    from,
    to: from,
    nodes: { northFlow: { g: 9600, l: 0 }, southFlow: { g: 12.5, l: 0 } },
  })),
});

async function storeAggregate(key: string, value: DispatchAggregate) {
  await env.dispatch.put(key, JSON.stringify(value));
}

async function getJson(path: string) {
  const { response } = await requestWorker(path);
  return { response, json: (await response.json()) as any };
}

describe("aggregates api", () => {
  it("returns the latest aggregated date and the latest metered HVDC date", async () => {
    await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-12");
    await env.dispatch_kv.put("latestMeteredHvdcDate", "2026-09-30");

    const { json } = await getJson("/v1/dispatch/aggregates");

    expect(json).toEqual({ latestDate: "2026-10-12", latestHvdcDate: "2026-09-30" });
  });

  it("returns a month's daily totals as net MWh for each node", async () => {
    await storeAggregate("aggregate-daily-2026-10", aggregate("2026-10-01", "2026-10-02"));

    const { response, json } = await getJson("/v1/dispatch/aggregates/2026/10");

    expect(response.status).toBe(200);
    expect(json).toEqual({
      series: ["ATI2201 ATI0", "HLY2201 HLY1", "HLY2201 HLY5"],
      data: [
        ["2026-10-01", 1200, 2399.5, 9000],
        ["2026-10-02", 1200, 2399.5, 9000],
      ],
      hvdc: NO_HVDC,
    });
  });

  it("accepts single digit months", async () => {
    await storeAggregate("aggregate-daily-2026-01", aggregate("2026-01-01"));

    const { response } = await getJson("/v1/dispatch/aggregates/2026/1");

    expect(response.status).toBe(200);
  });

  it.each(["13", "0", "oct", "1.5"])("rejects the month %s", async (month) => {
    const { response, json } = await getJson(`/v1/dispatch/aggregates/2026/${month}`);

    expect(response.status).toBe(400);
    expect(json).toEqual({ message: "Invalid month, expected 1-12" });
  });

  it.each(["/v1/dispatch/aggregates/26/weekly", "/v1/dispatch/aggregates/202a/10"])(
    "rejects the year in %s",
    async (path) => {
      const { response, json } = await getJson(path);

      expect(response.status).toBe(400);
      expect(json).toEqual({ message: "Invalid year, expected one like 2026" });
    },
  );

  it.each([
    ["weekly", "/v1/dispatch/aggregates/2026/weekly", "aggregate-weekly-2026"],
    ["monthly", "/v1/dispatch/aggregates/2026/monthly", "aggregate-monthly-2026"],
    ["annual", "/v1/dispatch/aggregates/annual", "aggregate-annual"],
  ])("returns the %s totals", async (_, path, key) => {
    await storeAggregate(key, aggregate("2026-01-01"));

    const { json } = await getJson(path);

    expect(json.data).toEqual([["2026-01-01", 1200, 2399.5, 9000]]);
  });

  describe("national generation by fuel each quarter", () => {
    it("has MBIE's quarters, then each year's monthly aggregates summed by fuel", async () => {
      await storeAggregate("aggregate-monthly-1997", {
        data: [
          {
            from: "1997-10-01",
            to: "1997-10-31",
            nodes: { "ATI2201 ATI0": { g: 1200, l: 0 }, ABY0111: { g: 0, l: 800 } },
          },
        ],
      });
      await storeAggregate("aggregate-monthly-2026", aggregate("2026-01-01", "2026-02-01"));

      const { response, json } = await getJson("/v1/dispatch/aggregates/quarterly");

      expect(response.status).toBe(200);
      const quarters = json.data.map((row: [string]) => row[0]);
      expect(quarters.slice(0, 2)).toEqual(["1974-01-01", "1974-04-01"]);
      expect(quarters.slice(-3)).toEqual(["1997-07-01", "1997-10-01", "2026-01-01"]);
      const hydro = json.series.indexOf("Hydro") + 1;
      const gas = json.series.indexOf("Gas") + 1;
      const coalGas = json.series.indexOf("Coal/Gas") + 1;
      expect(json.data.at(-2)[hydro]).toBe(1200);
      expect(json.data.at(-1)[hydro]).toBe(2400);
      expect(json.data.at(-1)[gas]).toBe(18000);
      expect(json.data.at(-1)[coalGas]).toBe(4799);
    });

    it("is cached until the next day is due to be aggregated", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-15T09:00:00Z"));
      await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-13", {
        metadata: { updatedAt: Date.now() - 6 * 60 * 60 * 1000 },
      });

      const { response } = await getJson("/v1/dispatch/aggregates/quarterly");

      expect(response.headers.get("Cache-Control")).toBe("max-age=64800");
      vi.useRealTimers();
    });
  });

  it("filters to nodes starting with any of the given prefixes", async () => {
    await storeAggregate("aggregate-daily-2026-10", aggregate("2026-10-01"));

    const { json } = await getJson("/v1/dispatch/aggregates/2026/10?nodes=HLY2201 HLY1, ATI2201");

    expect(json).toEqual({
      series: ["ATI2201 ATI0", "HLY2201 HLY1"],
      data: [["2026-10-01", 1200, 2399.5]],
      hvdc: NO_HVDC,
    });
  });

  it("returns 404 for periods with no data", async () => {
    const { response, json } = await getJson("/v1/dispatch/aggregates/2019/10");

    expect(response.status).toBe(404);
    expect(json).toEqual({ message: "No data for this period" });
  });

  describe("the HVDC", () => {
    it("returns the MWh it sent north and south in each day", async () => {
      await storeAggregate("aggregate-daily-2026-10", aggregate("2026-10-01", "2026-10-02"));
      await storeAggregate("aggregate-hvdc-daily-2026-10", hvdcAggregate("2026-10-01"));

      const { json } = await getJson("/v1/dispatch/aggregates/2026/10");

      expect(json.hvdc).toEqual({
        series: ["northFlow", "southFlow"],
        data: [["2026-10-01", 9600, 12.5]],
      });
    });

    it.each([
      [
        "weekly",
        "/v1/dispatch/aggregates/2026/weekly",
        "aggregate-weekly-2026",
        "aggregate-hvdc-weekly-2026",
      ],
      [
        "monthly",
        "/v1/dispatch/aggregates/2026/monthly",
        "aggregate-monthly-2026",
        "aggregate-hvdc-monthly-2026",
      ],
      ["annual", "/v1/dispatch/aggregates/annual", "aggregate-annual", "aggregate-hvdc-annual"],
    ])("returns its %s totals", async (_, path, key, hvdcKey) => {
      await storeAggregate(key, aggregate("2026-01-01"));
      await storeAggregate(hvdcKey, hvdcAggregate("2026-01-01"));

      const { json } = await getJson(path);

      expect(json.hvdc.data).toEqual([["2026-01-01", 9600, 12.5]]);
    });

    it("isn't filtered by node", async () => {
      await storeAggregate("aggregate-daily-2026-10", aggregate("2026-10-01"));
      await storeAggregate("aggregate-hvdc-daily-2026-10", hvdcAggregate("2026-10-01"));

      const { json } = await getJson("/v1/dispatch/aggregates/2026/10?nodes=ATI2201");

      expect(json.series).toEqual(["ATI2201 ATI0"]);
      expect(json.hvdc.series).toEqual(["northFlow", "southFlow"]);
    });

    it("isn't returned on its own for periods without any generation", async () => {
      await storeAggregate("aggregate-hvdc-daily-1996-10", hvdcAggregate("1996-10-01"));

      const { response } = await getJson("/v1/dispatch/aggregates/1996/10");

      expect(response.status).toBe(404);
    });
  });

  describe("days that haven't been aggregated yet", () => {
    // the live dispatch's net MW for each node at each interval
    async function storeLiveDispatch(data: (string | number)[][]) {
      await saveLiveDay({ series: ["ATI2201 ATI0", "HLY2201 HLY1"], data });
    }

    beforeEach(async () => {
      // midday on 24 October in NZ
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-23T23:00:00Z"));
      await storeLiveDispatch([
        ["2026-10-23T00:00:00", 50, -1],
        ["2026-10-23T12:00:00", 50, -1],
        // today, up to midday
        ["2026-10-24T00:00:00", 100, 0],
        ["2026-10-24T11:55:00", 100, 0],
      ]);
    });

    it("come from the live dispatch, and are cached for 5 minutes", async () => {
      await storeAggregate("aggregate-daily-2026-10", aggregate("2026-10-21", "2026-10-22"));
      await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-22", {
        metadata: { updatedAt: Date.now() },
      });

      const { response, json } = await getJson("/v1/dispatch/aggregates/2026/10");

      expect(json).toEqual({
        series: ["ATI2201 ATI0", "HLY2201 HLY1", "HLY2201 HLY5"],
        data: [
          ["2026-10-21", 1200, 2399.5, 9000],
          ["2026-10-22", 1200, 2399.5, 9000],
          ["2026-10-23", 1200, -24, 0],
          ["2026-10-24", 1200, 0, 0],
        ],
        hvdc: NO_HVDC,
      });
      expect(response.headers.get("Cache-Control")).toBe("max-age=300");
    });

    // the aggregate file can have the day before latestAggregatedDispatchDate does, as KV takes a while to update
    it.each(["2026-10-23", "2026-10-22"])(
      "are replaced by the aggregated day once it's available (latest date %s)",
      async (latestDate) => {
        await storeAggregate("aggregate-daily-2026-10", aggregate("2026-10-22", "2026-10-23"));
        await env.dispatch_kv.put("latestAggregatedDispatchDate", latestDate);

        const { json } = await getJson("/v1/dispatch/aggregates/2026/10");

        expect(json.data).toEqual([
          ["2026-10-22", 1200, 2399.5, 9000],
          ["2026-10-23", 1200, 2399.5, 9000],
          ["2026-10-24", 1200, 0, 0],
        ]);
      },
    );

    it("aren't added for days the daily sync has passed without a file", async () => {
      await storeAggregate("aggregate-daily-2026-10", aggregate("2026-10-22"));
      await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-23");

      const { json } = await getJson("/v1/dispatch/aggregates/2026/10");

      expect(json.data.map((row: any[]) => row[0])).toEqual(["2026-10-22", "2026-10-24"]);
    });

    it("are returned for a month that doesn't have any aggregated days yet", async () => {
      // 00:05 on 1 November in NZ
      vi.setSystemTime(new Date("2026-10-31T11:05:00Z"));
      await storeLiveDispatch([
        ["2026-10-31T00:00:00", 50, 0],
        ["2026-11-01T00:00:00", 100, 0],
      ]);
      await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-30");

      const { response, json } = await getJson("/v1/dispatch/aggregates/2026/11");

      expect(response.status).toBe(200);
      expect(json).toEqual({
        series: ["ATI2201 ATI0"],
        data: [["2026-11-01", 8.333]],
        hvdc: NO_HVDC,
      });
      expect((await getJson("/v1/dispatch/aggregates/2026/10")).json.data).toEqual([
        ["2026-10-31", 1200],
      ]);
    });

    it("are filtered by node", async () => {
      await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-22");

      const { json } = await getJson("/v1/dispatch/aggregates/2026/10?nodes=HLY2201");

      expect(json).toEqual({
        series: ["HLY2201 HLY1"],
        data: [
          ["2026-10-23", -24],
          ["2026-10-24", 0],
        ],
        hvdc: NO_HVDC,
      });
    });

    it("count a day over the whole of it once it has ended", async () => {
      // 00:05 on 25 October in NZ, so the 24th is over
      vi.setSystemTime(new Date("2026-10-24T11:05:00Z"));
      await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-23");

      const { json } = await getJson("/v1/dispatch/aggregates/2026/10?nodes=ATI2201");

      expect(json.data).toEqual([["2026-10-24", 2400]]);
    });

    it("don't include days after today", async () => {
      await storeLiveDispatch([["2026-10-25T00:00:00", 100, 0]]);
      await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-23");
      vi.mocked(readLiveDay).mockClear();

      const { json } = await getJson("/v1/dispatch/aggregates/2026/10?nodes=ATI2201");

      expect(json.data).toEqual([["2026-10-24", 1200]]);
      expect(readLiveDay).not.toHaveBeenCalledWith("2026-10-25");
    });

    // a day of the live dispatch is about a MB, so it's only read when it could have days for the period
    it("aren't read for months that have ended, or for the weekly, monthly and annual totals", async () => {
      await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-22");
      vi.mocked(readLiveDay).mockClear();

      for (const [path, key] of [
        ["/v1/dispatch/aggregates/2026/9", "aggregate-daily-2026-09"],
        ["/v1/dispatch/aggregates/2026/weekly", "aggregate-weekly-2026"],
        ["/v1/dispatch/aggregates/2026/monthly", "aggregate-monthly-2026"],
        ["/v1/dispatch/aggregates/annual", "aggregate-annual"],
      ] as const) {
        await storeAggregate(key, aggregate("2026-01-01"));
        expect((await getJson(path)).json.data).toEqual([["2026-01-01", 1200, 2399.5, 9000]]);
      }
      expect(readLiveDay).not.toHaveBeenCalled();
    });
  });

  describe("caching", () => {
    const NOW = new Date("2026-10-15T09:00:00Z").getTime();
    const HOUR_MS = 60 * 60 * 1000;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW);
    });

    // updatedAt is when new days were last aggregated, as stored by syncDispatchAggregates. EMI's HVDC goes up to the
    // same date unless it's given. each call is a new visitor's first request, rather than one the edge cache answers
    async function getCacheControl(
      path: string,
      key: string,
      latestDate?: string,
      updatedAt = NOW - 6 * HOUR_MS,
      latestHvdcDate = latestDate,
    ) {
      clearEdgeCache();
      await storeAggregate(key, aggregate("2026-01-01"));
      if (latestDate) {
        await env.dispatch_kv.put("latestAggregatedDispatchDate", latestDate, {
          metadata: { updatedAt },
        });
      }
      if (latestHvdcDate) {
        await env.dispatch_kv.put("latestMeteredHvdcDate", latestHvdcDate);
      }
      const { response } = await requestWorker(path);
      return response.headers.get("Cache-Control");
    }

    it("caches complete periods for 30 days", async () => {
      expect(
        await getCacheControl(
          "/v1/dispatch/aggregates/2026/9",
          "aggregate-daily-2026-09",
          "2026-10-01",
        ),
      ).toBe("max-age=2592000");
      expect(
        await getCacheControl(
          "/v1/dispatch/aggregates/2025/monthly",
          "aggregate-monthly-2025",
          "2026-01-01",
        ),
      ).toBe("max-age=2592000");
    });

    // until then its days come from em6
    it("doesn't treat periods as complete until EMI has published the HVDC's flows for all of them", async () => {
      const path = "/v1/dispatch/aggregates/2026/9";
      expect(
        await getCacheControl(
          path,
          "aggregate-daily-2026-09",
          "2026-10-12",
          NOW - 6 * HOUR_MS,
          "2026-08-31",
        ),
      ).toBe("max-age=64800");
      expect(
        await getCacheControl(
          path,
          "aggregate-daily-2026-09",
          "2026-10-12",
          NOW - 6 * HOUR_MS,
          "2026-09-30",
        ),
      ).toBe("max-age=2592000");
    });

    it("doesn't read the live dispatch for months that have been aggregated while their HVDC is still from em6", async () => {
      vi.mocked(readLiveDay).mockClear();

      await getCacheControl(
        "/v1/dispatch/aggregates/2026/9",
        "aggregate-daily-2026-09",
        "2026-10-12",
        NOW - 6 * HOUR_MS,
        "2026-08-31",
      );

      expect(readLiveDay).not.toHaveBeenCalled();
    });

    it("caches periods that are still receiving data until a day after the last update", async () => {
      // updated 6 hours ago, so the next day is due in 18 hours
      expect(
        await getCacheControl(
          "/v1/dispatch/aggregates/2026/10",
          "aggregate-daily-2026-10",
          "2026-10-12",
        ),
      ).toBe("max-age=64800");
      expect(
        await getCacheControl(
          "/v1/dispatch/aggregates/2026/10",
          "aggregate-daily-2026-10",
          "2026-10-31",
        ),
      ).toBe("max-age=64800");
      expect(
        await getCacheControl(
          "/v1/dispatch/aggregates/2026/10",
          "aggregate-daily-2026-10",
          "2026-10-14",
          NOW - 1000,
        ),
      ).toBe("max-age=86399");
    });

    it("caches periods that are still receiving data briefly once the next day is overdue", async () => {
      expect(
        await getCacheControl(
          "/v1/dispatch/aggregates/2026/10",
          "aggregate-daily-2026-10",
          "2026-10-13",
          NOW - 24 * HOUR_MS,
        ),
      ).toBe("max-age=300");
      expect(
        await getCacheControl(
          "/v1/dispatch/aggregates/2026/10",
          "aggregate-daily-2026-10",
          "2026-10-12",
          NOW - 30 * HOUR_MS,
        ),
      ).toBe("max-age=300");
    });

    it("caches periods that are still receiving data briefly if the last update time isn't known", async () => {
      // e.g. aggregated before the update time was recorded
      await storeAggregate("aggregate-daily-2026-10", aggregate("2026-10-01"));
      await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-14");

      const { response } = await requestWorker("/v1/dispatch/aggregates/2026/10");

      expect(response.headers.get("Cache-Control")).toBe("max-age=300");
    });

    it("treats weeks as incomplete until the last week of the year could have ended", async () => {
      // the last ISO week of 2025 runs until Sunday 4 January 2026
      expect(
        await getCacheControl(
          "/v1/dispatch/aggregates/2025/weekly",
          "aggregate-weekly-2025",
          "2026-01-03",
        ),
      ).toBe("max-age=64800");
      expect(
        await getCacheControl(
          "/v1/dispatch/aggregates/2025/weekly",
          "aggregate-weekly-2025",
          "2026-01-04",
        ),
      ).toBe("max-age=2592000");
    });

    it("treats annual totals as incomplete, as the current year is always included", async () => {
      expect(
        await getCacheControl("/v1/dispatch/aggregates/annual", "aggregate-annual", "2030-01-01"),
      ).toBe("max-age=64800");
    });

    it("caches briefly before anything has been aggregated", async () => {
      expect(
        await getCacheControl("/v1/dispatch/aggregates/2026/9", "aggregate-daily-2026-09"),
      ).toBe("max-age=300");
    });
  });
});
