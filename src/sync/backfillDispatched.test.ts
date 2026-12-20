import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { backfillDispatched } from "./backfillDispatched";
import { LATEST_AGGREGATED_DATE_KEY } from "./syncDispatchAggregates";
import {
  downloadedDates,
  emiDispatchRow as row,
  mockEmiDispatchFiles as mockEmi,
} from "../testing/fixtures";
import {
  getDispatchedThrough,
  markDispatchedThrough,
  markSyncedThrough,
  readEmiDailyFile,
  saveEmiDailyFile,
} from "../stores/dispatchDays";

// stored before the daily sync kept what units were dispatched to
const WITHOUT_DISPATCHED = {
  "2023-08-01T00:00:00": [{ p: "GOR0331 KWD0", l: 0, g: 20, c: 1, m: false }],
};
// stored before the daily sync kept units' initial MW, with what they were dispatched to as g
const WITHOUT_INITIAL = {
  "2023-08-01T00:00:00": [{ p: "GOR0331 KWD0", l: 0, g: "5", c: "1" }],
};
// a unit dispatched to its initial MW has nothing to keep, and nor does a load node
const NOTHING_TO_KEEP = {
  "2023-08-01T00:00:00": [
    { p: "ATI2201 ATI0", l: 0, g: 50, c: 100, m: true },
    { p: "ABY0111", l: 20, g: 0, c: 100 },
  ],
};

describe("backfillDispatched", () => {
  it("downloads the days stored without what units were dispatched to, from the first day of curtailment", async () => {
    await saveEmiDailyFile("2023-07-31", WITHOUT_DISPATCHED);
    await saveEmiDailyFile("2023-08-01", WITHOUT_DISPATCHED);
    await saveEmiDailyFile("2023-08-02", NOTHING_TO_KEEP);
    await saveEmiDailyFile("2023-08-03", WITHOUT_INITIAL);
    await markSyncedThrough("2023-08-03");
    await env.dispatch_kv.put(LATEST_AGGREGATED_DATE_KEY, "2023-08-02");
    const requests = mockEmi([
      {
        date: "20230801",
        rows: [row("2023-08-01T00:00", "GOR0331", "KWD0", 1, 0, 20, 5)],
      },
      { date: "20230803" },
    ]);

    await backfillDispatched();

    expect(downloadedDates(requests)).toEqual(["20230801", "20230803"]);
    expect(await readEmiDailyFile("2023-08-01")).toEqual({
      "2023-08-01T00:00:00": [{ p: "GOR0331 KWD0", l: 0, g: 20, c: 1, m: false, d: 5 }],
    });
    expect(await readEmiDailyFile("2023-07-31")).toEqual(WITHOUT_DISPATCHED);
    expect(await getDispatchedThrough()).toBe("2023-08-03");
    // in case EMI republished them since they were synced
    expect(await env.dispatch_kv.get("dispatchDatesToReaggregate")).toBe(
      JSON.stringify(["2023-08-01"]),
    );
  });

  it("only checks the days synced since it caught up, and doesn't download those the daily sync kept it for", async () => {
    await saveEmiDailyFile("2026-12-18", WITHOUT_DISPATCHED);
    await saveEmiDailyFile("2026-12-19", {
      "2026-12-19T00:00:00": [{ p: "GOR0331 KWD0", l: 0, g: 20, c: 1, m: false, d: 5 }],
    });
    await markSyncedThrough("2026-12-19");
    await markDispatchedThrough("2026-12-18");
    const requests = mockEmi([]);

    await backfillDispatched();

    expect(requests).toEqual([]);
    expect(await getDispatchedThrough()).toBe("2026-12-19");
  });

  it("doesn't go past the synced-through day, as the daily sync can be about to replace the files after it", async () => {
    await saveEmiDailyFile("2023-08-01", NOTHING_TO_KEEP);
    await saveEmiDailyFile("2023-08-02", WITHOUT_DISPATCHED);
    await markSyncedThrough("2023-08-01");
    const requests = mockEmi([]);

    await backfillDispatched();

    expect(requests).toEqual([]);
    expect(await getDispatchedThrough()).toBe("2023-08-01");
  });

  it("does nothing before the daily dispatch has been synced", async () => {
    const requests = mockEmi([]);

    await backfillDispatched();

    expect(requests).toEqual([]);
    expect(await getDispatchedThrough()).toBeNull();
  });
});
