import { describe, expect, it } from "vitest";

import { intervalEndOf, tradingPeriodOf } from "./tradingPeriod";

describe("tradingPeriodOf", () => {
  it("counts each half hour from midnight", () => {
    expect(tradingPeriodOf("2026-12-18T00:00:00")).toBe(1);
    expect(tradingPeriodOf("2026-12-18T00:25:00")).toBe(1);
    expect(tradingPeriodOf("2026-12-18T00:30:00")).toBe(2);
    expect(tradingPeriodOf("2026-12-18T18:30:00")).toBe(38);
    expect(tradingPeriodOf("2026-12-18T23:55:00")).toBe(48);
  });

  it("skips the hour that's missed when daylight saving starts, for a day of 46", () => {
    expect(tradingPeriodOf("2026-09-27T01:55:00")).toBe(4);
    expect(tradingPeriodOf("2026-09-27T03:00:00")).toBe(5);
    expect(tradingPeriodOf("2026-09-27T23:55:00")).toBe(46);
  });

  it("counts the hour that repeats when daylight saving ends twice, for a day of 50", () => {
    expect(tradingPeriodOf("2026-04-05T01:55:00")).toBe(4);
    // the stored intervals have no UTC offset, so the repeated hour is its second time through
    expect(tradingPeriodOf("2026-04-05T02:00:00")).toBe(7);
    expect(tradingPeriodOf("2026-04-05T02:30:00")).toBe(8);
    expect(tradingPeriodOf("2026-04-05T03:00:00")).toBe(9);
    expect(tradingPeriodOf("2026-04-05T23:55:00")).toBe(50);
  });
});

describe("intervalEndOf", () => {
  it("is the next interval, the day after for the last", () => {
    expect(intervalEndOf("2026-12-18T18:30:00")).toBe("2026-12-18T18:35:00");
    expect(intervalEndOf("2026-12-18T23:55:00")).toBe("2026-12-19T00:00:00");
  });

  it("skips the hour that's missed when daylight saving starts", () => {
    expect(intervalEndOf("2026-09-27T01:55:00")).toBe("2026-09-27T03:00:00");
  });
});
