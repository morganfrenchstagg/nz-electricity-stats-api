import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { syncDispatch } from "./syncDispatch";
import { checkForMissingUnits } from "../services/missingUnits/missingUnitChecker";
import { mockFetch } from "../testing/fetchMock";
import { EMI_RTD_URL, outage, POCP_OUTAGES_URL, rtd } from "../testing/fixtures";
import { RealTimeDispatch } from "../models/realTimeDispatch";
import { PocpOutage } from "../models/pocpOutage";

const latestDispatch = [rtd("ATI2201 ATI0", 50, 0, 120.5), rtd("ALB0331", 0, 20, 130)];

function mockApis({
  dispatch = latestDispatch,
  dispatchStatus = 200,
  outages = [outage("ATI_0")] as PocpOutage[],
  outagesStatus = 200,
} = {}) {
  return mockFetch({
    [EMI_RTD_URL]: () => Response.json(dispatch, { status: dispatchStatus }),
    [POCP_OUTAGES_URL]: () => Response.json({ items: outages }, { status: outagesStatus }),
    [env.SLACK_WEBHOOK_URL as string]: () => new Response("ok"),
  });
}

async function getJson(bucket: R2Bucket, key: string) {
  return await (await bucket.get(key))?.json();
}

describe("syncDispatch", () => {
  beforeEach(() => {
    // 22:01 in NZ
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-14T09:01:00Z"));
  });

  it("skips syncing within 5 minutes of the last interval", async () => {
    await env.dispatch_kv.put("latestDispatchTime", JSON.stringify("2026-10-14T21:57:00"));
    const requests = mockApis();

    await syncDispatch();

    expect(requests).toEqual([]);
  });

  it("stores the latest dispatch and starts the timeseries on the first sync", async () => {
    const requests = mockApis();

    await syncDispatch();

    expect(requests[0].headers.get("Ocp-Apim-Subscription-Key")).toBe(env.EMI_API_KEY);
    // records when it last got new data, for the stale data check
    expect(await env.dispatch_kv.getWithMetadata("latestDispatchTime")).toEqual({
      value: JSON.stringify("2026-10-14T22:00:00"),
      metadata: { updatedAt: Date.now() },
    });
    expect(JSON.parse((await env.dispatch_kv.get("latestDispatch"))!)).toEqual(latestDispatch);
    expect(await getJson(env.dispatch, "timeseries")).toEqual({
      series: ["ATI2201 ATI0", "ALB0331"],
      data: [["2026-10-14T22:00:00", 50, -20]],
      pricing: [["2026-10-14T22:00:00", 120.5, 130]],
    });
  });

  it("appends new intervals to the existing timeseries", async () => {
    await env.dispatch_kv.put("latestDispatchTime", JSON.stringify("2026-10-14T21:55:00"));
    await env.dispatch.put(
      "timeseries",
      JSON.stringify({
        series: ["ATI2201 ATI0", "ALB0331"],
        data: [["2026-10-14T21:55:00", 45, -18]],
        pricing: [["2026-10-14T21:55:00", 110, 115]],
      }),
    );
    mockApis();

    await syncDispatch();

    expect(await getJson(env.dispatch, "timeseries")).toEqual({
      series: ["ATI2201 ATI0", "ALB0331"],
      data: [
        ["2026-10-14T21:55:00", 45, -18],
        ["2026-10-14T22:00:00", 50, -20],
      ],
      pricing: [
        ["2026-10-14T21:55:00", 110, 115],
        ["2026-10-14T22:00:00", 120.5, 130],
      ],
    });
  });

  describe("each day's live dispatch", () => {
    const yesterday = {
      series: ["ATI2201 ATI0", "ALB0331"],
      data: [["2026-10-13T23:55:00", 40, -15]],
      pricing: [["2026-10-13T23:55:00", 100, 105]],
    };

    it("adds the interval to its day's file, and keeps the day's latest intervals as the tail", async () => {
      await env.dispatch.put(
        "live-dispatch-20261014",
        JSON.stringify({
          series: ["ALB0331"],
          data: [["2026-10-14T21:55:00", -18]],
          pricing: [["2026-10-14T21:55:00", 115]],
        }),
      );
      mockApis();

      await syncDispatch();

      // the day's nodes keep their columns, with new ones added after them
      const day = {
        series: ["ALB0331", "ATI2201 ATI0"],
        data: [
          ["2026-10-14T21:55:00", -18, 0],
          ["2026-10-14T22:00:00", -20, 50],
        ],
        pricing: [
          ["2026-10-14T21:55:00", 115, 0],
          ["2026-10-14T22:00:00", 130, 120.5],
        ],
      };
      expect(await getJson(env.dispatch, "live-dispatch-20261014")).toEqual(day);
      expect(await getJson(env.dispatch, "live-dispatch-tail")).toEqual({
        date: "2026-10-14",
        ...day,
      });
    });

    it("starts a new file for each day, leaving the day before's as it was", async () => {
      await env.dispatch.put("live-dispatch-20261013", JSON.stringify(yesterday));
      mockApis();

      await syncDispatch();

      expect(await getJson(env.dispatch, "live-dispatch-20261013")).toEqual(yesterday);
      expect(await getJson(env.dispatch, "live-dispatch-20261014")).toEqual({
        series: ["ATI2201 ATI0", "ALB0331"],
        data: [["2026-10-14T22:00:00", 50, -20]],
        pricing: [["2026-10-14T22:00:00", 120.5, 130]],
      });
    });

    it("keeps only the day's last 12 intervals in the tail", async () => {
      const times = Array.from(
        { length: 20 },
        (_, i) => `2026-10-14T20:${String(i * 3).padStart(2, "0")}:00`,
      );
      await env.dispatch.put(
        "live-dispatch-20261014",
        JSON.stringify({
          series: ["ATI2201 ATI0", "ALB0331"],
          data: times.map((time) => [time, 50, -20]),
          pricing: times.map((time) => [time, 120, 130]),
        }),
      );
      mockApis();

      await syncDispatch();

      const tail = (await getJson(env.dispatch, "live-dispatch-tail")) as { data: any[][] };
      expect(tail.data).toHaveLength(12);
      expect(tail.data.at(-1)![0]).toBe("2026-10-14T22:00:00");
      expect(tail.data[0][0]).toBe(times[9]);
    });

    // the live days were only in the 3-day timeseries before they had files of their own
    describe("starting from the 3-day timeseries", () => {
      const legacy = {
        series: ["ATI2201 ATI0", "ALB0331"],
        data: [
          ["2026-10-12T23:55:00", 30, -10],
          ["2026-10-13T23:55:00", 40, -15],
          ["2026-10-14T21:55:00", 45, -18],
        ],
        pricing: [
          ["2026-10-12T23:55:00", 90, 95],
          ["2026-10-13T23:55:00", 100, 105],
          ["2026-10-14T21:55:00", 110, 115],
        ],
      };

      beforeEach(async () => {
        await env.dispatch_kv.put("latestDispatchTime", JSON.stringify("2026-10-14T21:55:00"));
        await env.dispatch.put("timeseries", JSON.stringify(legacy));
        // EMI has published the 12th
        await env.dispatch.put("dispatch-20261012", JSON.stringify({}));
      });

      it("starts today's file from it, and gives the days EMI hasn't published their own", async () => {
        mockApis();

        await syncDispatch();

        expect(await getJson(env.dispatch, "live-dispatch-20261014")).toEqual({
          series: ["ATI2201 ATI0", "ALB0331"],
          data: [
            ["2026-10-14T21:55:00", 45, -18],
            ["2026-10-14T22:00:00", 50, -20],
          ],
          pricing: [
            ["2026-10-14T21:55:00", 110, 115],
            ["2026-10-14T22:00:00", 120.5, 130],
          ],
        });
        expect(await getJson(env.dispatch, "live-dispatch-20261013")).toEqual(yesterday);
        expect(await env.dispatch.get("live-dispatch-20261012")).toBeNull();
      });

      it("doesn't replace a day's file that's already been started", async () => {
        const started = { ...yesterday, data: [["2026-10-13T23:55:00", 1, 1]] };
        await env.dispatch.put("live-dispatch-20261013", JSON.stringify(started));
        mockApis();

        await syncDispatch();

        expect(await getJson(env.dispatch, "live-dispatch-20261013")).toEqual(started);
      });

      it("isn't read again once today's file has been started", async () => {
        await env.dispatch.put(
          "live-dispatch-20261014",
          JSON.stringify({ series: [], data: [], pricing: [] }),
        );
        mockApis();

        await syncDispatch();

        expect(await env.dispatch.get("live-dispatch-20261013")).toBeNull();
      });
    });
  });

  it("doesn't rewrite the dispatch when EMI hasn't published a new interval yet", async () => {
    await env.dispatch_kv.put("latestDispatchTime", JSON.stringify("2026-10-14T21:55:00"));
    const stale = [rtd("ATI2201 ATI0", 45, 0, 110, "2026-10-14T21:55:00")];
    mockApis({ dispatch: stale });

    await syncDispatch();

    expect(await env.dispatch.get("timeseries")).toBeNull();
    expect(await env.dispatch.get("live-dispatch-20261014")).toBeNull();
    expect(await env.dispatch_kv.get("latestDispatch")).toBeNull();
  });

  it("stores the generation outages by unit", async () => {
    const outages = [outage("ATI_0"), outage("NOT_A_UNIT")];
    const requests = mockApis({ outages });

    await syncDispatch();

    const pocpUrl = new URL(
      requests.find((request) => request.url.startsWith(POCP_OUTAGES_URL))!.url,
    );
    expect(pocpUrl.searchParams.getAll("planningStatus")).toEqual(["CONFIRMED", "COMPLETED"]);
    expect(pocpUrl.searchParams.getAll("category")).toEqual(["GENERATION", "EMBEDDED_GENERATION"]);
    expect(JSON.parse((await env.dispatch_kv.get("latestOutages"))!)).toEqual({
      "ATI2201 ATI0": [outages[0]],
    });
  });

  it.each([
    { problem: "returns an error", outagesStatus: 500, outages: [outage("HLY_1")] },
    { problem: "returns no outages", outagesStatus: 200, outages: [] },
  ])("keeps the cached outages when POCP $problem", async ({ outagesStatus, outages }) => {
    const cachedOutages = JSON.stringify({ "ATI2201 ATI0": [outage("ATI_0")] });
    await env.dispatch_kv.put("latestOutages", cachedOutages);
    mockApis({ outagesStatus, outages });

    await syncDispatch();

    expect(await env.dispatch_kv.get("latestOutages")).toBe(cachedOutages);
    // the dispatch is still synced
    expect(await env.dispatch_kv.get("latestDispatchTime")).toBe(
      JSON.stringify("2026-10-14T22:00:00"),
    );
  });

  it("still refreshes outages when the EMI API fails", async () => {
    mockApis({ dispatchStatus: 500, outages: [outage("ATI_0")] });

    await syncDispatch();

    expect(await env.dispatch_kv.get("latestDispatchTime")).toBeNull();
    expect(await env.dispatch.get("timeseries")).toBeNull();
    expect(JSON.parse((await env.dispatch_kv.get("latestOutages"))!)).toHaveProperty(
      "ATI2201 ATI0",
    );
  });

  describe("missing units", () => {
    const unknownUnit = rtd("XYZ2201 XYZ0", 10, 0, 100);

    function slackRequests(requests: Request[]) {
      return requests.filter((request) => request.url === env.SLACK_WEBHOOK_URL);
    }

    async function storeMissingUnitsFor(dispatch: RealTimeDispatch[]) {
      const missingUnits = await checkForMissingUnits(
        dispatch.map((item) => item.PointOfConnectionCode),
      );
      await env.dispatch_kv.put("missingUnit", JSON.stringify(missingUnits));
    }

    it("records missing units without notifying on the first sync", async () => {
      const requests = mockApis({ dispatch: [...latestDispatch, unknownUnit] });

      await syncDispatch();

      expect(slackRequests(requests)).toEqual([]);
      const missingUnits = JSON.parse((await env.dispatch_kv.get("missingUnit"))!);
      expect(missingUnits.generation.notInGeneratorList).toEqual(["XYZ2201 XYZ0"]);
    });

    it("notifies Slack when the missing units change", async () => {
      await storeMissingUnitsFor(latestDispatch);
      const requests = mockApis({ dispatch: [...latestDispatch, unknownUnit] });

      await syncDispatch();

      const [slackRequest] = slackRequests(requests);
      expect(slackRequest.method).toBe("POST");
      expect(((await slackRequest.json()) as { text: string }).text).toContain(
        "Missing unit in generator list: `XYZ2201 XYZ0`",
      );
    });

    it("doesn't notify Slack when the missing units are unchanged", async () => {
      await storeMissingUnitsFor([...latestDispatch, unknownUnit]);
      const requests = mockApis({ dispatch: [...latestDispatch, unknownUnit] });

      await syncDispatch();

      expect(slackRequests(requests)).toEqual([]);
    });
  });

  it("notifies Slack when a unit beats its generation record", async () => {
    await env.dispatch_kv.put(
      "historicalGenerationRecords",
      JSON.stringify({
        syncedTo: "20261013",
        records: { "ATI2201 ATI0": { mw: 45, time: "2024-03-03T18:30:00" } },
      }),
    );
    const requests = mockApis();

    await syncDispatch();

    const [slackRequest] = requests.filter((request) => request.url === env.SLACK_WEBHOOK_URL);
    expect(((await slackRequest.json()) as { text: string }).text).toContain(
      "*Ātiamuri* (`ATI2201 ATI0`) is generating *50 MW*, a new record",
    );
  });

  describe("units over capacity", () => {
    // Ātiamuri's capacity is 84MW
    const overCapacity = [rtd("ATI2201 ATI0", 90, 0, 120.5), rtd("ALB0331", 0, 20, 130)];

    async function slackMessages(requests: Request[]) {
      const slackRequests = requests.filter((request) => request.url === env.SLACK_WEBHOOK_URL);
      return await Promise.all(
        slackRequests.map(async (request) => ((await request.json()) as { text: string }).text),
      );
    }

    it("notifies Slack when a unit generates more than its capacity", async () => {
      const requests = mockApis({ dispatch: overCapacity });

      await syncDispatch();

      expect(await slackMessages(requests)).toEqual([
        "⚠️ *Ātiamuri* (`ATI2201 ATI0`) is generating *90 MW*, above its capacity of 84 MW in the generator list",
      ]);
      expect(JSON.parse((await env.dispatch_kv.get("unitsOverCapacity"))!)).toEqual({
        "ATI2201 ATI0": 84,
      });
    });

    it("doesn't notify Slack again for a unit it's already notified about", async () => {
      await env.dispatch_kv.put("unitsOverCapacity", JSON.stringify({ "ATI2201 ATI0": 84 }));
      const requests = mockApis({ dispatch: overCapacity });

      await syncDispatch();

      expect(await slackMessages(requests)).toEqual([]);
    });

    it("notifies Slack again when the unit's capacity has changed since", async () => {
      await env.dispatch_kv.put("unitsOverCapacity", JSON.stringify({ "ATI2201 ATI0": 80 }));
      const requests = mockApis({ dispatch: overCapacity });

      await syncDispatch();

      expect(await slackMessages(requests)).toHaveLength(1);
      expect(JSON.parse((await env.dispatch_kv.get("unitsOverCapacity"))!)).toEqual({
        "ATI2201 ATI0": 84,
      });
    });
  });
});
