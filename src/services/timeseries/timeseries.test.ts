import { it, describe, expect } from "vitest";

import {
  filterTimeseriesSince,
  generateTimeseries,
  liveTailCovers,
  toLiveTail,
} from "./timeseries";
import { rtd } from "../../testing/fixtures";

const at1330 = "2026-05-29T13:30:00";
const at1335 = "2026-05-29T13:35:00";

describe("generateTimeseries", () => {
  it("empty dataset should generate a timeseries based on the input", () => {
    const timeseries = generateTimeseries({ series: [], data: [], pricing: [] }, [
      rtd("ABY0111", 0, 2.576, 94.08, at1330),
      rtd("ARA2201 ARA0", 72, 0, 100.27, at1330),
    ]);
    expect(timeseries).toEqual({
      series: ["ABY0111", "ARA2201 ARA0"],
      data: [[at1330, -2.576, 72]],
      pricing: [[at1330, 94.08, 100.27]],
    });
  });

  it("existing dataset should generate a timeseries based on the input", () => {
    const existingTimeseries = {
      series: ["ABY0111", "ARA2201 ARA0"],
      data: [[at1330, -2.576, 72]],
      pricing: [[at1330, 5, 10]],
    };

    const timeseries = generateTimeseries(existingTimeseries, [
      rtd("ABY0111", 0, 3, 94.08, at1335),
      rtd("ARA2201 ARA0", 70, 0, 100.27, at1335),
    ]);
    expect(timeseries).toEqual({
      series: ["ABY0111", "ARA2201 ARA0"],
      data: [
        [at1330, -2.576, 72],
        [at1335, -3, 70],
      ],
      pricing: [
        [at1330, 5, 10],
        [at1335, 94.08, 100.27],
      ],
    });
  });

  it("existing dataset should generate a timeseries based on the input + new node", () => {
    const existingTimeseries = {
      series: ["ABY0111", "ARA2201 ARA0"],
      data: [[at1330, -2.576, 72]],
      pricing: [[at1330, 5, 10]],
    };

    const timeseries = generateTimeseries(existingTimeseries, [
      rtd("ABY0111", 0, 3, 94.08, at1335),
      rtd("ARA2201 ARA0", 70, 0, 100.27, at1335),
      rtd("BRB0331 RUK99", 0, 8.82, 111.5, at1335),
    ]);
    expect(timeseries).toEqual({
      series: ["ABY0111", "ARA2201 ARA0", "BRB0331 RUK99"],
      data: [
        [at1330, -2.576, 72, 0],
        [at1335, -3, 70, -8.82],
      ],
      pricing: [
        [at1330, 5, 10, 0],
        [at1335, 94.08, 100.27, 111.5],
      ],
    });
  });

  it("keeps the existing columns when the dispatch lists the nodes in a different order", () => {
    // this is unlikely to happen based on my observation of the api behaviour, but testing this edge case just in case
    const existingTimeseries = {
      series: ["ABY0111", "ARA2201 ARA0", "BRB0331 RUK99"],
      data: [[at1330, -2.576, 72, -1]],
      pricing: [[at1330, 0.01, 100, 12]],
    };

    const timeseries = generateTimeseries(existingTimeseries, [
      rtd("ABY0111", 0, 3, 94.08, at1335),
      rtd("BRB0331 RUK99", 0, 8.82, 111.5, at1335),
      rtd("ARA2201 ARA0", 70, 0, 100.27, at1335),
    ]);
    expect(timeseries).toEqual({
      series: ["ABY0111", "ARA2201 ARA0", "BRB0331 RUK99"],
      data: [
        [at1330, -2.576, 72, -1],
        [at1335, -3, 70, -8.82],
      ],
      pricing: [
        [at1330, 0.01, 100, 12],
        [at1335, 94.08, 100.27, 111.5],
      ],
    });
  });

  it("existing dataset should generate the same timeseries if it already contains this timestamp", () => {
    const existingTimeseries = {
      series: ["ABY0111", "ARA2201 ARA0"],
      data: [[at1330, -2.576, 72]],
      pricing: [],
    };

    const timeseries = generateTimeseries(existingTimeseries, [
      rtd("ABY0111", 0, 3, 94.08, at1330),
      rtd("ARA2201 ARA0", 70, 0, 100.27, at1330),
    ]);
    expect(timeseries).toEqual(existingTimeseries);
  });

  it("existing dataset should generate the same timeseries if rtd input is empty", () => {
    const existingTimeseries = {
      series: ["ABY0111", "ARA2201 ARA0"],
      data: [[at1330, -2.576, 72]],
      pricing: [],
    };

    expect(generateTimeseries(existingTimeseries, [])).toEqual(existingTimeseries);
  });

  it("existing dataset should generate a timeseries based on the input + removed node", () => {
    const existingTimeseries = {
      series: ["ABY0111", "ARA2201 ARA0", "BRB0331 RUK99"],
      data: [[at1330, -2.576, 72, -8.82]],
      pricing: [],
    };

    const timeseries = generateTimeseries(existingTimeseries, [
      rtd("ABY0111", 0, 3, 94.08, at1335),
      rtd("ARA2201 ARA0", 70, 0, 100.27, at1335),
    ]);
    expect(timeseries).toEqual({
      series: ["ABY0111", "ARA2201 ARA0", "BRB0331 RUK99"],
      data: [
        [at1330, -2.576, 72, -8.82],
        [at1335, -3, 70, 0],
      ],
      pricing: [
        [at1330, 0, 0, 0],
        [at1335, 94.08, 100.27, 0],
      ],
    });
  });

  it("keeps every row of the day", () => {
    const timestamp = (i: number) =>
      `2026-05-29T${String(Math.floor(i / 12)).padStart(2, "0")}:${String((i % 12) * 5).padStart(2, "0")}:00`;
    const existingTimeseries = {
      series: ["ABY0111"],
      data: Array.from({ length: 870 }, (_, i) => [timestamp(i), i]),
      pricing: Array.from({ length: 870 }, (_, i) => [timestamp(i), i]),
    };

    const timeseries = generateTimeseries(existingTimeseries, [
      rtd("ABY0111", 3, 0, 94.08, "2026-07-01T13:30:00"),
    ]);

    expect(timeseries.data).toHaveLength(871);
    expect(timeseries.pricing).toHaveLength(871);
    expect(timeseries.data[0]).toEqual([timestamp(0), 0]);
  });

  // todo - no pricing data available
  it("should add pricing data if none already existed", () => {
    const existingTimeseries = {
      series: ["ABY0111", "ARA2201 ARA0"],
      data: [[at1330, -2.576, 72]],
      pricing: [],
    };

    const timeseries = generateTimeseries(existingTimeseries, [
      rtd("ABY0111", 0, 3, 94.08, at1335),
      rtd("ARA2201 ARA0", 70, 0, 100.27, at1335),
      rtd("BRB0331 RUK99", 0, 8.82, 111.5, at1335),
    ]);
    expect(timeseries).toEqual({
      series: ["ABY0111", "ARA2201 ARA0", "BRB0331 RUK99"],
      data: [
        [at1330, -2.576, 72, 0],
        [at1335, -3, 70, -8.82],
      ],
      pricing: [
        [at1330, 0, 0, 0],
        [at1335, 94.08, 100.27, 111.5],
      ],
    });
  });
});

describe("filterTimeseriesSince", () => {
  const timeseries = {
    series: ["ABY0111", "ARA2201 ARA0"],
    data: [
      ["2026-05-29T23:55:00", -2.5, 70],
      ["2026-05-30T00:00:00", -2.576, 72],
      ["2026-05-30T00:05:00", -3, 71],
    ],
    pricing: [
      ["2026-05-29T23:55:00", 93, 99],
      ["2026-05-30T00:00:00", 94.08, 100.27],
      ["2026-05-30T00:05:00", 95, 101],
    ],
  };

  it("keeps only the rows after the timestamp", () => {
    expect(filterTimeseriesSince(timeseries, "2026-05-29T23:55:00")).toEqual({
      series: ["ABY0111", "ARA2201 ARA0"],
      data: [
        ["2026-05-30T00:00:00", -2.576, 72],
        ["2026-05-30T00:05:00", -3, 71],
      ],
      pricing: [
        ["2026-05-30T00:00:00", 94.08, 100.27],
        ["2026-05-30T00:05:00", 95, 101],
      ],
    });
  });

  it("keeps the series when there are no rows after the timestamp", () => {
    expect(filterTimeseriesSince(timeseries, "2026-05-30T00:05:00")).toEqual({
      series: ["ABY0111", "ARA2201 ARA0"],
      data: [],
      pricing: [],
    });
  });
});

describe("the live tail", () => {
  const time = (i: number) =>
    `2026-05-30T${String(Math.floor(i / 12)).padStart(2, "0")}:${String((i % 12) * 5).padStart(2, "0")}:00`;
  const day = (intervals: number) => ({
    series: ["ABY0111"],
    data: Array.from({ length: intervals }, (_, i) => [time(i), i]),
    pricing: Array.from({ length: intervals }, (_, i) => [time(i), i * 10]),
  });

  it("keeps the day's last 12 intervals, with all of its nodes", () => {
    const tail = toLiveTail(day(20), "2026-05-30");

    expect(tail.date).toBe("2026-05-30");
    expect(tail.series).toEqual(["ABY0111"]);
    expect(tail.data).toEqual(day(20).data.slice(8));
    expect(tail.pricing).toEqual(day(20).pricing.slice(8));
  });

  it("covers a since at or after its first interval", () => {
    const tail = toLiveTail(day(20), "2026-05-30");

    expect(liveTailCovers(tail, "2026-05-30", time(8))).toBe(true);
    expect(liveTailCovers(tail, "2026-05-30", time(19))).toBe(true);
    expect(liveTailCovers(tail, "2026-05-30", time(7))).toBe(false);
  });

  it("covers any since when it has the whole day so far", () => {
    const tail = toLiveTail(day(5), "2026-05-30");

    expect(liveTailCovers(tail, "2026-05-30", "2026-05-29T23:00:00")).toBe(true);
  });

  it("doesn't cover other dates", () => {
    const tail = toLiveTail(day(5), "2026-05-30");

    expect(liveTailCovers(tail, "2026-05-29", "2026-05-29T23:00:00")).toBe(false);
  });
});
