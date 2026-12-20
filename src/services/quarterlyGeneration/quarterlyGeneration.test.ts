import { describe, expect, it } from "vitest";

import { DispatchAggregate } from "../../models/dispatchAggregate";
import { getMonthBounds } from "../dispatchAggregation/dispatchAggregation";
import { getQuarterlyGeneration } from "./quarterlyGeneration";

const month = (from: string, nodes: DispatchAggregate["data"][number]["nodes"]) => ({
  from,
  to: getMonthBounds(from.slice(0, 7)).to,
  nodes,
});

// a row's value for each fuel, by fuel
function byFuel(series: string[], row: (string | number)[]) {
  return Object.fromEntries(series.map((fuel, index) => [fuel, row[index + 1]]));
}

describe("getQuarterlyGeneration", () => {
  it("has MBIE's quarters from 1974 to September 1997", () => {
    const { series, data } = getQuarterlyGeneration([]);

    expect(series).toEqual([
      "Hydro",
      "Geothermal",
      "Wind",
      "Solar",
      "Gas",
      "Coal/Gas",
      "Diesel",
      "Other",
    ]);
    expect(data).toHaveLength(95);
    // MBIE's March 1974 quarter, whose net generation it gives as 4120.681 GWh
    expect(data[0]![0]).toBe("1974-01-01");
    expect(byFuel(series, data[0]!).Hydro).toBe(3201000);
    const [, ...values] = data[0]!;
    expect(values.reduce((sum, value) => sum + value, 0)).toBeCloseTo(4120681.47, 0);
    expect(data.at(-1)![0]).toBe("1997-07-01");
  });

  // MBIE has 272 GWh of coal, 134 GWh of oil, and 1.899 GWh of biogas, 146.012 GWh of wood and 4.608 GWh of waste heat
  it("names MBIE's fuels as generators.json does, with the ones the dispatch data doesn't have as Other", () => {
    const { series, data } = getQuarterlyGeneration([]);

    expect(byFuel(series, data[0]!)).toEqual({
      Hydro: 3201000,
      Geothermal: 299500,
      Wind: 0,
      Solar: 0,
      Gas: 61662.5,
      "Coal/Gas": 272000,
      Diesel: 134000,
      Other: 152518.97,
    });
  });

  it("sums the units' generation by fuel in each quarter from October 1997", () => {
    const { series, data } = getQuarterlyGeneration([
      {
        data: [
          month("1997-08-01", { "ATI2201 ATI0": { g: 999, l: 0 } }),
          month("1997-10-01", {
            "ATI2201 ATI0": { g: 100, l: 0 },
            "HLY2201 HLY1": { g: 300, l: 0 },
          }),
          month("1997-11-01", {
            "ATI2201 ATI0": { g: 50.5, l: 0.5 },
            "HLY2201 HLY5": { g: 200, l: 0 },
          }),
        ],
      },
      { data: [month("1998-01-01", { "ATI2201 ATI0": { g: 70, l: 0 } })] },
    ]);

    // 1997's third quarter is MBIE's, as the metered data only has August and September of it
    expect(data.find((row) => row[0] === "1997-07-01")![1]).toBe(6040758);
    expect(data.slice(-2).map((row) => row[0])).toEqual(["1997-10-01", "1998-01-01"]);
    expect(byFuel(series, data.at(-2)!)).toMatchObject({
      Hydro: 150,
      Gas: 200,
      "Coal/Gas": 300,
      Other: 0,
    });
    expect(byFuel(series, data.at(-1)!)).toMatchObject({ Hydro: 70, Gas: 0 });
  });

  it("has MBIE's wind until June 2004 and its solar until June 2015, which the metered data doesn't have", () => {
    const { series, data } = getQuarterlyGeneration([
      {
        data: [
          month("2004-04-01", {
            "ATI2201 ATI0": { g: 100, l: 0 },
            "WDV1101 TAP0": { g: 5, l: 0 },
          }),
          month("2004-07-01", { "WDV1101 TAP0": { g: 20, l: 0 } }),
        ],
      },
      { data: [month("2015-04-01", {}), month("2015-07-01", {})] },
    ]);

    const quarter = (from: string) =>
      byFuel(
        series,
        data.find((row) => row[0] === from)!,
      );
    // MBIE has 61.621 GWh of wind in the June 2004 quarter, and 6.237 GWh of solar in the June 2015 quarter
    expect(quarter("2004-04-01")).toMatchObject({
      Hydro: 100,
      Wind: 61621.437,
      Solar: 0,
    });
    expect(quarter("2004-07-01")).toMatchObject({ Wind: 20 });
    expect(quarter("2015-04-01")).toMatchObject({ Wind: 0, Solar: 6236.739 });
    expect(quarter("2015-07-01")).toMatchObject({ Solar: 0 });
  });

  it("leaves out load, and units whose net energy in the quarter is below 0", () => {
    const { series, data } = getQuarterlyGeneration([
      {
        data: [
          month("2026-01-01", {
            ABY0111: { g: 0, l: 500 },
            "HLY2201 HLY91": { g: 0, l: 40 },
            "ATI2201 ATI0": { g: 10, l: 0 },
          }),
        ],
      },
    ]);

    expect(series).not.toContain("Battery");
    const [, ...values] = data.at(-1)!;
    expect(values.reduce((sum, value) => sum + value, 0)).toBe(10);
  });

  it("lists the fuels in order, with any generators.json doesn't have after them", () => {
    const { series } = getQuarterlyGeneration([
      {
        data: [
          month("2026-01-01", {
            "XYZ0331 NEW0": { g: 5, l: 0 },
            "HLY2201 HLY1": { g: 5, l: 0 },
            "HWB0331 MAH0": { g: 5, l: 0 },
          }),
        ],
      },
    ]);

    expect(series).toEqual([
      "Hydro",
      "Geothermal",
      "Wind",
      "Solar",
      "Gas",
      "Coal/Gas",
      "Diesel",
      "Other",
      "Unknown",
    ]);
  });
});
