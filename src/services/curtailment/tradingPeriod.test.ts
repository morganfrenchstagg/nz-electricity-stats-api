import { describe, expect, it } from "vitest";

import { intervalMinutes, tradingPeriodOf } from "./tradingPeriod";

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

describe("intervalMinutes", () => {
  it("lasts until the next interval the day has, or midnight", () => {
    expect(intervalMinutes("2026-12-20T12:00:00", "2026-12-20T12:05:00")).toBe(5);
    expect(intervalMinutes("2026-12-20T12:00:00", "2026-12-20T12:20:00")).toBe(20);
    expect(intervalMinutes("2026-12-20T23:55:00", undefined)).toBe(5);
  });

  it("is at most an hour, for a file missing part of the day", () => {
    expect(intervalMinutes("2026-12-20T02:00:00", "2026-12-20T09:00:00")).toBe(60);
  });

  it("leaves out the hour that's skipped or repeats when daylight saving starts or ends", () => {
    expect(intervalMinutes("2026-09-27T01:55:00", "2026-09-27T03:00:00")).toBe(5);
    expect(intervalMinutes("2026-04-05T01:55:00", "2026-04-05T02:00:00")).toBe(5);
  });
});
