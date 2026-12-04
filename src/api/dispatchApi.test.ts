import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { requestWorker } from "../testing/requestWorker";
import { mockFetch } from "../testing/fetchMock";
import { EMI_RTD_URL, HVDC_TIMESERIES, outage, rtd } from "../testing/fixtures";
import { getSubstations } from "../clients/substations";
import { getGenerators } from "../clients/generators";

const latestDispatch = [rtd("ATI2201 ATI0", 50, 0, 120.5), rtd("ALB0331", 0, 20, 130)];

async function getJson(path: string) {
  const { response } = await requestWorker(path);
  return { response, json: (await response.json()) as any };
}

describe("dispatch api", () => {
  beforeEach(() => {
    // 22:01 in NZ
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-14T09:01:00Z"));
  });

  it.each(["/v1/dispatch/latest", "/v1/dispatch/delta"])(
    "%s returns 503 before the live dispatch has been synced",
    async (path) => {
      const { response, json } = await getJson(path);

      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(json).toEqual({ message: "Live dispatch data is temporarily unavailable" });
    },
  );

  describe("GET /v1/dispatch/latest", () => {
    beforeEach(async () => {
      await env.dispatch_kv.put("latestDispatch", JSON.stringify(latestDispatch));
      await env.dispatch_kv.put(
        "latestOutages",
        JSON.stringify({ "ATI2201 ATI0": [outage("ATI_0")] }),
      );
    });

    it("returns each substation with its points of connection", async () => {
      const { json } = await getJson("/v1/dispatch/latest");

      expect(json.lastUpdated).toBe("2026-10-14T22:00:00");
      expect(json.substations).toHaveLength((await getSubstations()).length);
      expect(json.substations.find((substation: any) => substation.siteId === "ALB")).toEqual({
        ...(await getSubstations()).find((substation) => substation.siteId === "ALB"),
        pointsOfConnection: [
          { pointOfConnectionCode: "ALB0331", load: 20, generation: 0, price: 130 },
        ],
      });
    });

    it("returns each generator unit with its dispatch and outages", async () => {
      const { json } = await getJson("/v1/dispatch/latest");

      expect(json.generators).toHaveLength((await getGenerators()).length);
      expect(json.generators.find((generator: any) => generator.site === "ATI").units).toEqual([
        {
          name: "Ātiamuri",
          unitCode: "ATI0",
          node: "ATI2201 ATI0",
          capacity: 84,
          fuel: "Hydro",
          fuelCode: "HYD",
          commissioned: "1958-11-16T12:00:00.000Z",
          dispatch: { load: 0, generation: 50, price: 120.5 },
          outages: [
            {
              outageBlock: "ATI_0",
              mwLost: 84,
              mwRemain: 0,
              from: "2026-10-14T08:00:00Z",
              until: "2026-10-16T05:00:00Z",
            },
          ],
        },
      ]);
    });

    it("leaves out dispatch for units that aren't in the latest dispatch", async () => {
      const { json } = await getJson("/v1/dispatch/latest");

      const [unit] = json.generators.find((generator: any) => generator.site === "ARI").units;
      expect(unit).not.toHaveProperty("dispatch");
      expect(unit.outages).toEqual([]);
    });
  });

  describe("GET /v1/dispatch/delta", () => {
    it("lists units missing from the definitions or the latest dispatch", async () => {
      await env.dispatch_kv.put(
        "latestDispatch",
        JSON.stringify([...latestDispatch, rtd("XYZ2201 XYZ0", 10, 0, 100)]),
      );

      const { json } = await getJson("/v1/dispatch/delta");

      expect(json.lastUpdated).toBe("2026-10-14T22:00:00");
      expect(json.missingUnits.generation.notInGeneratorList).toEqual(["XYZ2201 XYZ0"]);
      expect(json.missingUnits.generation.notInDispatchList).toContain("ARI1101 ARI0");
    });
  });

  describe("GET /v1/dispatch/rtd", () => {
    it("returns the real time dispatch straight from EMI", async () => {
      const requests = mockFetch({ [EMI_RTD_URL]: () => Response.json(latestDispatch) });

      const { json } = await getJson("/v1/dispatch/rtd");

      expect(json).toEqual(latestDispatch);
      expect(requests[0].headers.get("Ocp-Apim-Subscription-Key")).toBe(env.EMI_API_KEY);
    });
  });

  describe("GET /v1/dispatch/recent", () => {
    const timeseries = (latest: string) => ({
      series: ["ATI2201 ATI0"],
      data: [
        ["2026-10-14T21:45:00", 48],
        [latest, 50],
      ],
      pricing: [
        ["2026-10-14T21:45:00", 110],
        [latest, 120.5],
      ],
    });

    it("returns the recent timeseries, cached until the next interval should be available", async () => {
      await env.dispatch.put("timeseries", JSON.stringify(timeseries("2026-10-14T22:00:00")));

      const { response, json } = await getJson("/v1/dispatch/recent");

      expect(json).toEqual({
        ...timeseries("2026-10-14T22:00:00"),
        hvdc: { series: [], data: [] },
      });
      // the next interval is expected by 22:06, 5 minutes from now
      expect(response.headers.get("Cache-Control")).toBe("max-age=300");
    });

    it("is cached briefly when the next interval is overdue", async () => {
      await env.dispatch.put("timeseries", JSON.stringify(timeseries("2026-10-14T21:50:00")));

      const { response } = await getJson("/v1/dispatch/recent");

      expect(response.headers.get("Cache-Control")).toBe("max-age=30");
    });

    it("answers later requests from the edge cache until the next interval should be available", async () => {
      await env.dispatch.put("timeseries", JSON.stringify(timeseries("2026-10-14T22:00:00")));
      await (
        await requestWorker("/v1/dispatch/recent?since=2026-10-14T21:45:00")
      ).finishBackgroundWork();
      await env.dispatch.put("timeseries", JSON.stringify(timeseries("2026-10-14T22:05:00")));

      // 22:05, a minute before the next interval is expected
      vi.setSystemTime(new Date("2026-10-14T09:05:00Z"));
      const cached = await getJson("/v1/dispatch/recent?since=2026-10-14T21:45:00");
      expect(cached.json.data).toEqual([["2026-10-14T22:00:00", 50]]);
      expect(cached.response.headers.get("Age")).toBe("240");

      // 22:06
      vi.setSystemTime(new Date("2026-10-14T09:06:00Z"));
      const { json } = await getJson("/v1/dispatch/recent?since=2026-10-14T21:45:00");
      expect(json.data).toEqual([["2026-10-14T22:05:00", 50]]);
    });

    it("returns an empty timeseries before anything has been synced", async () => {
      const { response, json } = await getJson("/v1/dispatch/recent");

      expect(response.status).toBe(200);
      expect(json).toEqual({ series: [], data: [], pricing: [], hvdc: { series: [], data: [] } });
    });

    it("returns the recent HVDC, once it's been synced", async () => {
      await env.dispatch.put("timeseries", JSON.stringify(timeseries("2026-10-14T22:00:00")));
      await env.dispatch.put("hvdc", JSON.stringify(HVDC_TIMESERIES));

      const { json } = await getJson("/v1/dispatch/recent");

      expect(json).toEqual({ ...timeseries("2026-10-14T22:00:00"), hvdc: HVDC_TIMESERIES });
    });

    it("returns the HVDC before the dispatch has been synced", async () => {
      await env.dispatch.put("hvdc", JSON.stringify(HVDC_TIMESERIES));

      const { json } = await getJson("/v1/dispatch/recent");

      expect(json).toEqual({ series: [], data: [], pricing: [], hvdc: HVDC_TIMESERIES });
    });

    describe("?since", () => {
      beforeEach(async () => {
        await env.dispatch.put("timeseries", JSON.stringify(timeseries("2026-10-14T22:00:00")));
      });

      it("only returns the intervals after the timestamp", async () => {
        const { response, json } = await getJson("/v1/dispatch/recent?since=2026-10-14T21:45:00");

        expect(json).toEqual({
          series: ["ATI2201 ATI0"],
          data: [["2026-10-14T22:00:00", 50]],
          pricing: [["2026-10-14T22:00:00", 120.5]],
          hvdc: { series: [], data: [] },
        });
        expect(response.headers.get("Cache-Control")).toBe("max-age=300");
      });

      it("returns no intervals, cached until the next one should be available, when there's nothing newer", async () => {
        const { response, json } = await getJson("/v1/dispatch/recent?since=2026-10-14T22:00:00");

        expect(json).toEqual({
          series: ["ATI2201 ATI0"],
          data: [],
          pricing: [],
          hvdc: { series: [], data: [] },
        });
        expect(response.headers.get("Cache-Control")).toBe("max-age=300");
      });

      it("still returns all of the recent HVDC, as em6 publishes each half hour after the dispatch has passed it", async () => {
        await env.dispatch.put("hvdc", JSON.stringify(HVDC_TIMESERIES));

        const { json } = await getJson("/v1/dispatch/recent?since=2026-10-28T21:00:00");

        expect(json.hvdc).toEqual(HVDC_TIMESERIES);
      });

      it.each(["2026-10-14", "2026-10-14T22:00:00Z", "yesterday", ""])(
        "returns 400 for since=%s",
        async (since) => {
          const { response, json } = await getJson(
            `/v1/dispatch/recent?since=${encodeURIComponent(since)}`,
          );

          expect(response.status).toBe(400);
          expect(json).toEqual({
            message: "Invalid since, expected an NZ time like 2026-10-14T21:55:00",
          });
        },
      );
    });
  });

  describe("GET /v1/dispatch/:date", () => {
    beforeEach(async () => {
      await env.dispatch.put(
        "dispatch-20261012",
        JSON.stringify({
          "2026-10-12T00:00:00": [
            { p: "ATI2201 ATI0", g: "50", l: "0", c: "120.5" },
            { p: "ALB0331", g: "0", l: "20", c: "130" },
          ],
          "2026-10-12T00:05:00": [{ p: "ATI2201 ATI0", g: "52", l: "0", c: "118" }],
        }),
      );
    });

    it("returns the day's dispatch as a timeseries, with nodes missing from an interval at 0MW", async () => {
      const { response, json } = await getJson("/v1/dispatch/2026-10-12");

      expect(json).toEqual({
        series: ["ATI2201 ATI0", "ALB0331"],
        data: [
          ["2026-10-12T00:00:00", 50, -20],
          ["2026-10-12T00:05:00", 52, 0],
        ],
        pricing: [
          ["2026-10-12T00:00:00", 120.5, 130],
          ["2026-10-12T00:05:00", 118, null],
        ],
        hvdc: { series: [], data: [] },
        live: false,
      });
      expect(response.headers.get("Cache-Control")).toBe("max-age=86400");
    });

    it("returns a day's metered generation and load by trading period before the daily dispatch files begin, without prices", async () => {
      await env.dispatch.put(
        "metered-19970801",
        JSON.stringify({
          "1997-08-01T00:00:00": [
            { p: "ATI2201 ATI0", g: 50, l: 0 },
            { p: "HLY2201 huntly_1_4", g: 700.5, l: 0 },
            { p: "ABY0111", g: 0, l: 2.2 },
          ],
          "1997-08-01T00:30:00": [
            { p: "ATI2201 ATI0", g: 0, l: 0.4 },
            { p: "ABY0111", g: 0, l: 2.4 },
          ],
        }),
      );

      const { response, json } = await getJson("/v1/dispatch/1997-08-01");

      expect(json).toEqual({
        series: ["ATI2201 ATI0", "HLY2201 huntly_1_4", "ABY0111"],
        data: [
          ["1997-08-01T00:00:00", 50, 700.5, -2.2],
          ["1997-08-01T00:30:00", -0.4, 0, -2.4],
        ],
        pricing: [
          ["1997-08-01T00:00:00", null, null, null],
          ["1997-08-01T00:30:00", null, null, null],
        ],
        hvdc: { series: [], data: [] },
        live: false,
      });
      expect(response.headers.get("Cache-Control")).toBe("max-age=86400");
    });

    it("prefers a day's dispatch to its metered generation once the dispatch aggregates start", async () => {
      await env.dispatch.put(
        "metered-20261012",
        JSON.stringify({ "2026-10-12T00:00:00": [{ p: "ATI2201 ATI0", g: 1, l: 0 }] }),
      );

      const { json } = await getJson("/v1/dispatch/2026-10-12");

      expect((json as { data: unknown[] }).data[0]).toEqual(["2026-10-12T00:00:00", 50, -20]);
    });

    describe("the first, partial, day of dispatch files", () => {
      const dispatch = {
        "2020-09-10T09:35:00": [{ p: "ATI2201 ATI0", g: "50", l: "0", c: "100" }],
      };
      const metered = { "2020-09-10T00:00:00": [{ p: "ATI2201 ATI0", g: 40, l: 0 }] };

      it("uses its metered generation, as its aggregates do", async () => {
        await env.dispatch.put("dispatch-20200910", JSON.stringify(dispatch));
        await env.dispatch.put("metered-20200910", JSON.stringify(metered));

        const { json } = await getJson("/v1/dispatch/2020-09-10");

        expect((json as { data: unknown[] }).data).toEqual([["2020-09-10T00:00:00", 40]]);
      });

      it("uses its dispatch until its metered generation has been backfilled", async () => {
        await env.dispatch.put("dispatch-20200910", JSON.stringify(dispatch));

        const { json } = await getJson("/v1/dispatch/20200910");

        expect((json as { data: unknown[] }).data).toEqual([["2020-09-10T09:35:00", 50]]);
      });
    });

    it("accepts dates without dashes", async () => {
      const { json } = await getJson("/v1/dispatch/20261012");

      expect(json.series).toEqual(["ATI2201 ATI0", "ALB0331"]);
    });

    describe("the days EMI hasn't published yet", () => {
      // the live dispatch, to 22:00 today, in a file for each day
      const yesterday = {
        series: ["ATI2201 ATI0", "ALB0331"],
        data: [["2026-10-13T23:55:00", 40, -15]],
        pricing: [["2026-10-13T23:55:00", 100, 105]],
      };
      const today = {
        series: ["ATI2201 ATI0", "ALB0331"],
        data: [
          ["2026-10-14T00:00:00", 48, -18],
          ["2026-10-14T22:00:00", 50, -20],
        ],
        pricing: [
          ["2026-10-14T00:00:00", 110, 115],
          ["2026-10-14T22:00:00", 120.5, 130],
        ],
      };

      beforeEach(async () => {
        await env.dispatch.put("live-dispatch-20261013", JSON.stringify(yesterday));
        await env.dispatch.put("live-dispatch-20261014", JSON.stringify(today));
      });

      it("returns today's intervals so far from the live dispatch, cached until the next interval should be available", async () => {
        await env.dispatch.put(
          "hvdc-em6-20261014",
          JSON.stringify({ series: ["northFlow"], data: [["2026-10-14T00:00:00", 640]] }),
        );

        const { response, json } = await getJson("/v1/dispatch/2026-10-14");

        expect(json).toEqual({
          ...today,
          hvdc: { series: ["northFlow"], data: [["2026-10-14T00:00:00", 640]] },
          live: true,
        });
        // the next interval is expected by 22:06, 5 minutes from now
        expect(response.headers.get("Cache-Control")).toBe("max-age=300");
      });

      it("only reads the live dispatch for today, as EMI publishes each day's file the day after", async () => {
        const get = vi.spyOn(env.dispatch, "get");

        await getJson("/v1/dispatch/2026-10-14");

        expect(get).not.toHaveBeenCalledWith("dispatch-20261014");
        expect(get).not.toHaveBeenCalledWith("metered-20261014");
      });

      it("caches today briefly once its next interval is overdue", async () => {
        // 22:07
        vi.setSystemTime(new Date("2026-10-14T09:07:00Z"));

        const { response } = await getJson("/v1/dispatch/2026-10-14");

        expect(response.headers.get("Cache-Control")).toBe("max-age=30");
      });

      it("returns yesterday's from the live dispatch until EMI publishes it, cached for 5 minutes", async () => {
        const { response, json } = await getJson("/v1/dispatch/20261013");

        expect(json.data).toEqual(yesterday.data);
        expect(json.live).toBe(true);
        expect(response.headers.get("Cache-Control")).toBe("max-age=300");
      });

      it("caches yesterday only until the next interval is due, just after midnight", async () => {
        // 00:00 on the 14th, 5 minutes after yesterday's last interval
        vi.setSystemTime(new Date("2026-10-13T11:00:00Z"));
        await env.dispatch.delete("live-dispatch-20261014");

        const { response } = await getJson("/v1/dispatch/2026-10-13");

        expect(response.headers.get("Cache-Control")).toBe("max-age=60");
      });

      it("prefers EMI's file once it's published", async () => {
        await env.dispatch.put(
          "dispatch-20261013",
          JSON.stringify({ "2026-10-13T00:00:00": [{ p: "ATI2201 ATI0", g: 5, l: 0, c: 1 }] }),
        );

        const { response, json } = await getJson("/v1/dispatch/2026-10-13");

        expect(json.data).toEqual([["2026-10-13T00:00:00", 5]]);
        expect(json.live).toBe(false);
        expect(response.headers.get("Cache-Control")).toBe("max-age=86400");
      });

      it("returns 404 for a day without any intervals in the live dispatch", async () => {
        const { response } = await getJson("/v1/dispatch/2026-10-11");

        expect(response.status).toBe(404);
      });

      it("returns 404 for days after today without reading anything", async () => {
        const get = vi.spyOn(env.dispatch, "get");

        const { response } = await getJson("/v1/dispatch/2026-10-15");

        expect(response.status).toBe(404);
        expect(get).not.toHaveBeenCalled();
      });

      it("doesn't keep today in the edge cache past the next interval", async () => {
        await (await requestWorker("/v1/dispatch/2026-10-14")).finishBackgroundWork();
        await env.dispatch.put(
          "live-dispatch-20261014",
          JSON.stringify({
            ...today,
            data: [...today.data, ["2026-10-14T22:05:00", 52, -21]],
            pricing: [...today.pricing, ["2026-10-14T22:05:00", 118, 125]],
          }),
        );

        // 22:05, a minute before the next interval is expected
        vi.setSystemTime(new Date("2026-10-14T09:05:00Z"));
        const cached = await getJson("/v1/dispatch/2026-10-14");
        expect(cached.json.data).toHaveLength(2);

        // 22:06
        vi.setSystemTime(new Date("2026-10-14T09:06:00Z"));
        const { json } = await getJson("/v1/dispatch/2026-10-14");
        expect(json.data.at(-1)).toEqual(["2026-10-14T22:05:00", 52, -21]);
      });

      describe("?since", () => {
        // the last 12 of today's intervals, which the sync keeps to hand for clients polling for new ones
        const tail = { ...today, date: "2026-10-14" };

        it("answers from the tail, without reading the whole day", async () => {
          await env.dispatch.put("live-dispatch-tail", JSON.stringify(tail));
          const get = vi.spyOn(env.dispatch, "get");

          const { response, json } = await getJson("/v1/dispatch/2026-10-14?since=21:55:00");

          expect(json).toEqual({
            series: ["ATI2201 ATI0", "ALB0331"],
            data: [["2026-10-14T22:00:00", 50, -20]],
            pricing: [["2026-10-14T22:00:00", 120.5, 130]],
            hvdc: { series: [], data: [] },
            live: true,
          });
          expect(response.headers.get("Cache-Control")).toBe("max-age=300");
          expect(get).not.toHaveBeenCalledWith("live-dispatch-20261014");
        });

        it("returns no intervals, cached until the next one should be available, when there's nothing newer", async () => {
          await env.dispatch.put("live-dispatch-tail", JSON.stringify(tail));

          const { response, json } = await getJson("/v1/dispatch/2026-10-14?since=22:00:00");

          expect(json.data).toEqual([]);
          expect(json.pricing).toEqual([]);
          expect(json.series).toEqual(["ATI2201 ATI0", "ALB0331"]);
          expect(response.headers.get("Cache-Control")).toBe("max-age=300");
        });

        it("reads the whole day when since is before the tail's first interval", async () => {
          const twelve = Array.from({ length: 12 }, (_, i) => [
            `2026-10-14T21:${String(i * 5).padStart(2, "0")}:00`,
            50,
            -20,
          ]);
          await env.dispatch.put(
            "live-dispatch-tail",
            JSON.stringify({ ...tail, data: twelve, pricing: twelve }),
          );

          const { json } = await getJson("/v1/dispatch/2026-10-14?since=20:00:00");

          // the tail would have had 21:00 to 21:55
          expect(json.data).toEqual([["2026-10-14T22:00:00", 50, -20]]);
        });

        it("reads the whole day when the tail is for another day", async () => {
          await env.dispatch.put(
            "live-dispatch-tail",
            JSON.stringify({ ...yesterday, date: "2026-10-13" }),
          );

          const { json } = await getJson("/v1/dispatch/2026-10-14?since=21:55:00");

          expect(json.data).toEqual([["2026-10-14T22:00:00", 50, -20]]);
        });

        it("reads the whole day before the tail's been written", async () => {
          const { json } = await getJson("/v1/dispatch/2026-10-14?since=21:55:00");

          expect(json.data).toEqual([["2026-10-14T22:00:00", 50, -20]]);
        });

        it("still returns all of the day's HVDC, as em6 publishes each half hour after the dispatch has passed it", async () => {
          await env.dispatch.put("hvdc-em6-20261014", JSON.stringify(HVDC_TIMESERIES));

          const { json } = await getJson("/v1/dispatch/2026-10-14?since=22:00:00");

          expect(json.hvdc).toEqual(HVDC_TIMESERIES);
        });

        it("filters the days EMI has published too", async () => {
          const { json } = await getJson("/v1/dispatch/2026-10-12?since=00:00:00");

          expect(json).toMatchObject({
            data: [["2026-10-12T00:05:00", 52, 0]],
            pricing: [["2026-10-12T00:05:00", 118, null]],
            live: false,
          });
        });

        it("takes a time without seconds", async () => {
          const { json } = await getJson("/v1/dispatch/2026-10-14?since=21:55");

          expect(json.data).toEqual([["2026-10-14T22:00:00", 50, -20]]);
        });

        // the date is already in the path, so since is only a time of day
        it.each(["2026-10-14T21:55:00", "2026-10-14", "24:00", "9:55", "21:60", "yesterday", ""])(
          "returns 400 for since=%s",
          async (since) => {
            const { response, json } = await getJson(
              `/v1/dispatch/2026-10-14?since=${encodeURIComponent(since)}`,
            );

            expect(response.status).toBe(400);
            expect(json).toEqual({
              message: "Invalid since, expected an NZ time of day like 21:55:00",
            });
          },
        );
      });
    });

    it("returns 404 for a day that hasn't been synced", async () => {
      const { response, json } = await getJson("/v1/dispatch/2026-10-13");

      expect(response.status).toBe(404);
      expect(json).toEqual({ message: "No data for this date" });
    });

    it("reads days with numbers stored as numbers, as the daily sync now writes them", async () => {
      await env.dispatch.put(
        "dispatch-20261011",
        JSON.stringify({
          "2026-10-11T00:00:00": [
            { p: "ATI2201 ATI0", g: 50, l: 0, c: 120.5 },
            { p: "ALB0331", g: 0, l: 20, c: 130 },
          ],
        }),
      );

      const { json } = await getJson("/v1/dispatch/2026-10-11");

      expect(json.data).toEqual([["2026-10-11T00:00:00", 50, -20]]);
      expect(json.pricing).toEqual([["2026-10-11T00:00:00", 120.5, 130]]);
    });

    describe("the edge cache", () => {
      it("answers later requests for a day without reading it from R2 again", async () => {
        const first = await requestWorker("/v1/dispatch/2026-10-12");
        await first.finishBackgroundWork();
        const firstJson = await first.response.json();
        const get = vi.spyOn(env.dispatch, "get");
        vi.setSystemTime(new Date("2026-10-14T10:01:00Z"));

        const { response, json } = await getJson("/v1/dispatch/2026-10-12");

        expect(get).not.toHaveBeenCalled();
        expect(json).toEqual(firstJson);
        expect(response.headers.get("Cache-Control")).toBe("max-age=86400");
        // so browsers only keep it for the rest of the day it's cached for
        expect(response.headers.get("Age")).toBe("3600");
        expect(response.headers.get("X-Edge-Cached-At")).toBeNull();
        expect(response.headers.get("Link")).toBe(first.response.headers.get("Link"));
      });

      it("keeps each day for its max-age", async () => {
        await (await requestWorker("/v1/dispatch/2026-10-12")).finishBackgroundWork();
        await env.dispatch.put(
          "dispatch-20261012",
          JSON.stringify({ "2026-10-12T00:00:00": [{ p: "ATI2201 ATI0", g: 1, l: 0, c: 1 }] }),
        );
        vi.setSystemTime(new Date("2026-10-15T09:01:00Z"));

        const { response, json } = await getJson("/v1/dispatch/2026-10-12");

        expect(json.data).toEqual([["2026-10-12T00:00:00", 1]]);
        expect(response.headers.get("Age")).toBeNull();
      });

      it("doesn't keep days that haven't been synced yet", async () => {
        await (await requestWorker("/v1/dispatch/2026-10-13")).finishBackgroundWork();
        await env.dispatch.put(
          "dispatch-20261013",
          JSON.stringify({ "2026-10-13T00:00:00": [{ p: "ATI2201 ATI0", g: 5, l: 0, c: 1 }] }),
        );

        const { response } = await getJson("/v1/dispatch/2026-10-13");

        expect(response.status).toBe(200);
      });
    });

    describe("the HVDC", () => {
      const SERIES = ["northFlow", "southFlow", "northLimit", "southLimit"];
      const metered = {
        series: SERIES,
        data: [
          ["2026-10-12T00:00:00", 650.5, 0, null, null],
          ["2026-10-12T00:30:00", 0, 20, null, null],
        ],
      };
      const em6 = {
        series: SERIES,
        data: [
          ["2026-10-12T00:00:00", 640, 0, 1200, -650],
          ["2026-10-12T00:30:00", 0, -18, 1150, -640],
        ],
      };

      it("returns EMI's metered flows in each half hour, with em6's limits", async () => {
        await env.dispatch.put("hvdc-metered-20261012", JSON.stringify(metered));
        await env.dispatch.put("hvdc-em6-20261012", JSON.stringify(em6));

        const { json } = await getJson("/v1/dispatch/2026-10-12");

        expect(json.hvdc).toEqual({
          series: SERIES,
          data: [
            ["2026-10-12T00:00:00", 650.5, 0, 1200, -650],
            ["2026-10-12T00:30:00", 0, 20, 1150, -640],
          ],
        });
      });

      it("returns EMI's flows without limits for days em6 wasn't kept for", async () => {
        await env.dispatch.put("hvdc-metered-20261012", JSON.stringify(metered));

        const { json } = await getJson("/v1/dispatch/20261012");

        expect(json.hvdc).toEqual(metered);
      });

      it("returns em6's half hours until EMI has published the day's month", async () => {
        await env.dispatch.put("hvdc-em6-20261012", JSON.stringify(em6));

        const { json } = await getJson("/v1/dispatch/2026-10-12");

        expect(json.hvdc).toEqual(em6);
      });

      it("isn't returned on its own for a day without any dispatch", async () => {
        await env.dispatch.put("hvdc-metered-20261013", JSON.stringify(metered));

        const { response } = await getJson("/v1/dispatch/2026-10-13");

        expect(response.status).toBe(404);
      });
    });
  });
});
