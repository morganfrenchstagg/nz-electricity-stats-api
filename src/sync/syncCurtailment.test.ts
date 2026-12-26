import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import { queueCurtailmentRecalculation, syncCurtailment } from "./syncCurtailment";
import { markDispatchedThrough, saveEmiDailyFile } from "../stores/dispatchDays";
import { savePotentials } from "../stores/potentials";
import {
  CURTAILMENT_THROUGH_KEY,
  getLatestCurtailmentDay,
  readCurtailmentDay,
  readCurtailmentMonth,
} from "../stores/curtailment";

const KWD = "GOR0331 KWD0";
const KWD_OFFER = [
  { tranche: 1, megawatts: 5, price: 0 },
  { tranche: 2, megawatts: 38, price: 2.87 },
];

// a day where Kaiwera Downs stage 1 is held at its $0 block in its first interval, with a forecast of fogp
async function storeDay(date: string, { fogp = 20, dispatch = true, offers = true } = {}) {
  const key = date.replace(/-/g, "");
  if (dispatch) {
    await saveEmiDailyFile(date, {
      [`${date}T00:00:00`]: [{ p: KWD, l: 0, g: 5, c: 1, m: true }],
    });
  }
  if (offers) {
    await env.offers.put("offers-" + key, JSON.stringify({ "1": { [KWD]: KWD_OFFER } }));
    await env.offers.put("fogp-" + key, JSON.stringify({ "1": { [KWD]: fogp } }));
  }
}

// how far the dispatch backfill, offers sync and FOGP backfill have got
async function syncedThrough(dispatched: string, offers: string, fogp = offers) {
  await markDispatchedThrough(dispatched);
  await env.dispatch_kv.put("latestSyncedOffers", offers.replace(/-/g, ""));
  await env.dispatch_kv.put("latestBackfilledFogp", fogp.replace(/-/g, ""));
}

async function getQueue() {
  return JSON.parse((await env.dispatch_kv.get("curtailmentDatesToRecalculate")) ?? "[]");
}

describe("syncCurtailment", () => {
  it("calculates each day from the first day of curtailment that has its dispatch, offers and FOGP", async () => {
    await storeDay("2023-07-31");
    await storeDay("2023-08-01");
    await storeDay("2023-08-02", { fogp: 41 });
    await syncedThrough("2023-08-02", "2023-08-02");

    await syncCurtailment();

    expect(await readCurtailmentDay("2023-07-31")).toBeNull();
    expect(await readCurtailmentDay("2023-08-02")).toEqual({
      date: "2023-08-02",
      series: [KWD],
      data: [["2023-08-02T00:00:00", 36]],
      energy: { [KWD]: { price: 36, release: 0, other: 0 } },
    });
    expect(await readCurtailmentMonth("2023-08")).toEqual({
      "2023-08-01": { [KWD]: { price: 15, release: 0, other: 0 } },
      "2023-08-02": { [KWD]: { price: 36, release: 0, other: 0 } },
    });
    expect(await env.dispatch_kv.get(CURTAILMENT_THROUGH_KEY)).toBe("2023-08-02");
    expect(await getLatestCurtailmentDay()).toBe("2023-08-02");
  });

  it("waits for whichever of the dispatch, offers and FOGP is behind", async () => {
    for (const date of ["2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19"]) {
      await storeDay(date);
    }
    await env.dispatch_kv.put(CURTAILMENT_THROUGH_KEY, "2026-12-15");

    // the FOGP backfill hasn't got to the days the offers sync has
    await syncedThrough("2026-12-19", "2026-12-19", "2026-12-16");
    await syncCurtailment();
    expect(await env.dispatch_kv.get(CURTAILMENT_THROUGH_KEY)).toBe("2026-12-16");

    await syncedThrough("2026-12-19", "2026-12-18");
    await syncCurtailment();
    expect(await readCurtailmentDay("2026-12-18")).not.toBeNull();
    expect(await readCurtailmentDay("2026-12-19")).toBeNull();
    expect(await env.dispatch_kv.get(CURTAILMENT_THROUGH_KEY)).toBe("2026-12-18");
  });

  it("moves past a day missing its dispatch or offers, e.g. EMI didn't publish them", async () => {
    await storeDay("2026-12-17");
    await storeDay("2026-12-18", { offers: false });
    await storeDay("2026-12-19", { dispatch: false });
    await env.dispatch_kv.put(CURTAILMENT_THROUGH_KEY, "2026-12-16");
    await syncedThrough("2026-12-19", "2026-12-19");

    await syncCurtailment();

    expect(await readCurtailmentDay("2026-12-18")).toBeNull();
    expect(await readCurtailmentDay("2026-12-19")).toBeNull();
    expect(Object.keys((await readCurtailmentMonth("2026-12"))!)).toEqual(["2026-12-17"]);
    expect(await env.dispatch_kv.get(CURTAILMENT_THROUGH_KEY)).toBe("2026-12-19");
    // the latest day there's curtailment for, for /v1/curtailment/latest
    expect(await getLatestCurtailmentDay()).toBe("2026-12-17");
  });

  it("calculates the days whose dispatch EMI republished again, replacing them in their month", async () => {
    await storeDay("2026-12-17");
    await storeDay("2026-12-18");
    await env.dispatch_kv.put(CURTAILMENT_THROUGH_KEY, "2026-12-16");
    await syncedThrough("2026-12-18", "2026-12-18");
    await syncCurtailment();

    // republished: generating what it could
    await saveEmiDailyFile("2026-12-17", {
      "2026-12-17T00:00:00": [{ p: KWD, l: 0, g: 20, c: 5, m: true }],
    });
    // the days before curtailment begins are left out
    await queueCurtailmentRecalculation(["2023-07-31", "2026-12-17"]);
    expect(await getQueue()).toEqual(["2026-12-17"]);

    await syncCurtailment();

    expect((await readCurtailmentDay("2026-12-17"))?.data).toEqual([["2026-12-17T00:00:00", 0]]);
    // a day without curtailment has no units in its month
    expect(await readCurtailmentMonth("2026-12")).toEqual({
      "2026-12-17": {},
      "2026-12-18": { [KWD]: { price: 15, release: 0, other: 0 } },
    });
    expect(await getQueue()).toEqual([]);
    expect(await env.dispatch_kv.get(CURTAILMENT_THROUGH_KEY)).toBe("2026-12-18");
  });

  it("calculates a day republished while a run was calculating it from its old file again, once it's been passed", async () => {
    await storeDay("2026-12-17");
    await env.dispatch_kv.put(CURTAILMENT_THROUGH_KEY, "2026-12-16");
    await syncedThrough("2026-12-17", "2026-12-17");
    // republished, and queued, before the run that calculates it from the old file has moved the checkpoint past it
    await queueCurtailmentRecalculation(["2026-12-17"]);

    await syncCurtailment();
    expect(await getQueue()).toEqual(["2026-12-17"]);

    await saveEmiDailyFile("2026-12-17", {
      "2026-12-17T00:00:00": [{ p: KWD, l: 0, g: 20, c: 5, m: true }],
    });
    await syncCurtailment();

    expect((await readCurtailmentDay("2026-12-17"))?.data).toEqual([["2026-12-17T00:00:00", 0]]);
    expect(await getQueue()).toEqual([]);
  });

  it("calculates a day again once the market system's potentials have been saved for it", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-19T00:00:00Z") });
    await storeDay("2026-12-17");
    await storeDay("2026-12-18");
    await env.dispatch_kv.put(CURTAILMENT_THROUGH_KEY, "2026-12-16");
    await syncedThrough("2026-12-18", "2026-12-18");
    await syncCurtailment();

    vi.setSystemTime(Date.parse("2026-12-19T01:00:00Z"));
    await savePotentials("2026-12-17", { "2026-12-17T00:00:00": { [KWD]: 12 } });
    // its offers haven't been synced yet
    await savePotentials("2026-12-19", { "2026-12-19T00:00:00": { [KWD]: 12 } });
    await syncCurtailment();

    // 12MW rather than its forecast of 20MW
    expect((await readCurtailmentDay("2026-12-17"))?.data).toEqual([["2026-12-17T00:00:00", 7]]);
    expect((await readCurtailmentDay("2026-12-18"))?.data).toEqual([["2026-12-18T00:00:00", 15]]);
    expect(await readCurtailmentDay("2026-12-19")).toBeNull();

    // only once
    const put = vi.spyOn(env.dispatch, "put");
    vi.setSystemTime(Date.parse("2026-12-19T02:00:00Z"));
    await syncCurtailment();
    expect(put).not.toHaveBeenCalled();
  });

  it("does nothing before the dispatch, offers and FOGP have been synced", async () => {
    await storeDay("2023-08-01");
    await markDispatchedThrough("2023-08-01");
    await env.dispatch_kv.put("latestSyncedOffers", "20230801");

    await syncCurtailment();

    expect(await readCurtailmentDay("2023-08-01")).toBeNull();
    expect(await env.dispatch_kv.get(CURTAILMENT_THROUGH_KEY)).toBeNull();
  });
});
