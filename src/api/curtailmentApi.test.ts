import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { requestWorker } from "../testing/requestWorker";
import { CURTAILMENT_THROUGH_KEY, saveCurtailmentDays } from "../stores/curtailment";
import { CurtailmentDay } from "../services/curtailment/curtailment";

const KWD = "GOR0331 KWD0";
const KWE = "KIW2201 KWE0";
const WHL = "NMA0331 WHL0";

// a calculated day, with each unit's price-driven curtailment over it (MWh)
function day(date: string, energy: Record<string, number>): CurtailmentDay {
  const series = Object.keys(energy).sort();
  return {
    date,
    series,
    data: [[`${date}T00:00:00`, ...series.map((unit) => energy[unit]! * 12)]],
    energy: Object.fromEntries(
      series.map((unit) => [unit, { price: energy[unit]!, release: 0, other: 0 }]),
    ),
  };
}

async function getJson(path: string) {
  const { response } = await requestWorker(path);
  return { response, body: (await response.json()) as any };
}

describe("curtailment api", () => {
  beforeEach(async () => {
    await saveCurtailmentDays([
      day("2026-11-30", { [KWD]: 10, [WHL]: 0 }),
      day("2026-12-17", { [KWD]: 1, [KWE]: 2 }),
      {
        ...day("2026-12-18", { [KWD]: 3, [KWE]: 4 }),
        energy: {
          [KWD]: { price: 2.5, release: 0.5, other: 0 },
          [KWE]: { price: 4, release: 0, other: 0 },
        },
      },
    ]);
    // the sync has been through the next day, which was missing its offers
    await env.dispatch_kv.put(CURTAILMENT_THROUGH_KEY, "2026-12-19");
  });

  describe("GET /v1/curtailment/:date", () => {
    it("returns a day's curtailment at the start of each next interval, cached for a day", async () => {
      await saveCurtailmentDays([
        {
          ...day("2026-12-17", { [KWD]: 1, [KWE]: 2 }),
          data: [
            ["2026-12-17T00:00:00", 12, 24],
            ["2026-12-17T00:05:00", 0, 6],
          ],
        },
      ]);

      const { response, body } = await getJson("/v1/curtailment/20261217");

      expect(body).toEqual({
        ...day("2026-12-17", { [KWD]: 1, [KWE]: 2 }),
        data: [["2026-12-17T00:05:00", 12, 24]],
      });
      expect(response.headers.get("Cache-Control")).toBe("max-age=86400");
    });

    it("starts a day with the last interval of the day before", async () => {
      await saveCurtailmentDays([
        { ...day("2026-12-17", { [KWD]: 1 }), data: [["2026-12-17T23:55:00", 7]] },
      ]);

      const { body } = await getJson("/v1/curtailment/2026-12-18");

      expect(body.data).toEqual([["2026-12-18T00:00:00", 7, 0]]);
    });

    it("returns the latest day with curtailment, cached for an hour", async () => {
      const { response, body } = await getJson("/v1/curtailment/latest");

      expect(body.date).toBe("2026-12-18");
      expect(response.headers.get("Cache-Control")).toBe("max-age=3600");
    });

    it("returns 404 for a day that hasn't been calculated", async () => {
      const { response, body } = await getJson("/v1/curtailment/2026-12-19");

      expect(response.status).toBe(404);
      expect(body).toEqual({ message: "No curtailment for this date" });
    });

    it("returns 400 for a date that isn't one", async () => {
      const { response } = await getJson("/v1/curtailment/2026-02-30");

      expect(response.status).toBe(400);
    });
  });

  describe("GET /v1/curtailment", () => {
    it("returns each day's curtailment in the last 30 calculated, and over them by cause", async () => {
      const { response, body } = await getJson("/v1/curtailment");

      expect(body).toEqual({
        from: "2026-11-19",
        to: "2026-12-18",
        resolution: "daily",
        // White Hill wasn't curtailed, so it isn't listed
        series: [KWD, KWE],
        data: [
          ["2026-11-30", 10, 0],
          ["2026-12-17", 1, 2],
          ["2026-12-18", 3, 4],
        ],
        energy: {
          [KWD]: { price: 13.5, release: 0.5, other: 0 },
          [KWE]: { price: 6, release: 0, other: 0 },
        },
      });
      expect(response.headers.get("Cache-Control")).toBe("max-age=3600");
    });

    it("returns each month's curtailment, from the first day of curtailment by default", async () => {
      const { body } = await getJson("/v1/curtailment?resolution=monthly");

      expect(body.from).toBe("2023-08-01");
      expect(body.data).toEqual([
        ["2026-11-01", 10, 0],
        ["2026-12-01", 4, 6],
      ]);
    });

    it("ends the range at the latest day calculated", async () => {
      const { body } = await getJson("/v1/curtailment?from=2026-12-01&to=2026-12-31");

      expect(body.to).toBe("2026-12-18");
    });

    it("returns 400 for a range that starts after the latest day calculated", async () => {
      const { response, body } = await getJson("/v1/curtailment?from=2026-12-19");

      expect(response.status).toBe(400);
      expect(body).toEqual({
        message: "There's no curtailment after 2026-12-18, the latest day calculated",
      });
    });

    it("only has the days in the range", async () => {
      const { body } = await getJson("/v1/curtailment?from=2026-12-01&to=20261217");

      expect(body.series).toEqual([KWD, KWE]);
      expect(body.data).toEqual([["2026-12-17", 1, 2]]);
    });

    it("returns 400 for a range that's backwards, too long or has a date that isn't one", async () => {
      for (const query of [
        "from=2026-12-18&to=2026-12-01",
        "from=2025-12-17&to=2026-12-18",
        "from=2026-13-01",
        "resolution=weekly",
      ]) {
        const { response } = await getJson(`/v1/curtailment?${query}`);
        expect(response.status, query).toBe(400);
      }
    });

    it("returns 503 before any curtailment has been calculated", async () => {
      await env.dispatch_kv.delete("latestCurtailmentDay");

      const { response } = await getJson("/v1/curtailment");

      expect(response.status).toBe(503);
    });
  });
});
