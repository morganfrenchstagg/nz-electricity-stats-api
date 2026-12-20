import { describe, expect, it } from "vitest";

import { atDispatchedTimes, calculateCurtailment, DayFogp, DayOffers } from "./curtailment";
import { HistoricalDispatchRecord } from "../../models/historicalDispatchRecord";

const KWD = "GOR0331 KWD0";
const KWE = "KIW2201 KWE0";
const WHL = "NMA0331 WHL0";

// Kaiwera Downs' offers since 23 October 2026: a small block it always generates, then the rest at a few dollars
const KWD_OFFER = [
  { tranche: 1, megawatts: 5, price: 0 },
  { tranche: 2, megawatts: 38, price: 2.87 },
];
const KWE_OFFER = [
  { tranche: 1, megawatts: 16, price: 0.01 },
  { tranche: 2, megawatts: 138.8, price: 2.66 },
];

// a unit's record, with what it was dispatched to when that differs from its initial MW
function unit(
  p: string,
  price: number,
  initial: number,
  dispatched = initial,
): HistoricalDispatchRecord {
  return initial === dispatched
    ? { p, l: 0, g: initial, c: price, m: true }
    : { p, l: 0, g: initial, c: price, m: false, d: dispatched };
}

// both stages' offers and forecasts in trading period 1
function kaiwera(kwdFogp: number, kweFogp: number): { offers: DayOffers; fogp: DayFogp } {
  return {
    offers: { "1": { [KWD]: KWD_OFFER, [KWE]: KWE_OFFER } },
    fogp: { "1": { [KWD]: kwdFogp, [KWE]: kweFogp } },
  };
}

describe("calculateCurtailment", () => {
  it("is what a unit held at the offers it priced under the nodal price could have generated", () => {
    const { offers, fogp } = kaiwera(10.7, 38.8);

    const day = calculateCurtailment(
      "2026-12-18",
      // the Southland price is under both stages' higher tranches, so they're held at their cheap blocks (21MW)
      { "2026-12-18T00:00:00": [unit(KWD, 1.97, 5), unit(KWE, 1.96, 16)] },
      offers,
      fogp,
    );

    expect(day).toEqual({
      date: "2026-12-18",
      series: [KWD, KWE],
      data: [["2026-12-18T00:00:00", 5.7, 22.8]],
      energy: {
        [KWD]: { price: 0.475, release: 0, other: 0 },
        [KWE]: { price: 1.9, release: 0, other: 0 },
      },
    });
  });

  it("counts a unit setting the price, partly dispatched in one of its own tranches", () => {
    const { offers, fogp } = kaiwera(40, 120);

    const day = calculateCurtailment(
      "2026-12-18",
      // the price is just under Kaiwera Downs 2's $2.66 tranche, as it's the marginal unit
      { "2026-12-18T00:00:00": [unit(KWD, 2.6595, 5), unit(KWE, 2.6595, 70.2, 80)] },
      offers,
      fogp,
    );

    expect(day.data).toEqual([["2026-12-18T00:00:00", 35, 40]]);
  });

  it("doesn't count a unit generating less than its cheapest offers because that's all the wind there is", () => {
    // forecast under the cheap blocks, and dispatched to what it's generating
    const { offers, fogp } = kaiwera(1.4, 5.4);

    const day = calculateCurtailment(
      "2026-12-18",
      { "2026-12-18T00:00:00": [unit(KWD, 20.17, 0.913), unit(KWE, 20.07, 5.738)] },
      offers,
      fogp,
    );

    expect(day.data).toEqual([["2026-12-18T00:00:00", 0, 0]]);
  });

  it("doesn't count a unit priced in, generating what it can", () => {
    const { offers, fogp } = kaiwera(28.3, 97.2);

    // over both stages' offers. a forecast under what it's generating is the forecast's error
    const day = calculateCurtailment(
      "2026-12-02",
      { "2026-12-02T02:00:00": [unit(KWD, 16.5, 25.04), unit(KWE, 16.37, 109.057)] },
      offers,
      fogp,
    );

    expect(day.data).toEqual([["2026-12-02T02:00:00", 0, 0]]);
    expect(day.energy[KWE]).toEqual({ price: 0, release: 0, other: 0 });
  });

  it("counts a unit being stepped back up after it was held back as released", () => {
    const { offers, fogp } = kaiwera(36, 100);

    // the price is back over its offers, and it's dispatched 15MW over what it's generating at a time
    const day = calculateCurtailment(
      "2026-12-18",
      { "2026-12-18T00:00:00": [unit(KWD, 8.01, 5, 20.1), unit(KWE, 8.01, 16, 31.2)] },
      offers,
      fogp,
    );

    expect(day.data).toEqual([["2026-12-18T00:00:00", 15.9, 68.8]]);
    expect(day.energy[KWE]).toEqual({ price: 0, release: 5.733, other: 0 });
  });

  it("counts a unit dispatched under what it's generating for some other reason, e.g. a constraint", () => {
    const { offers, fogp } = kaiwera(40, 120);

    const day = calculateCurtailment(
      "2026-12-18",
      { "2026-12-18T00:00:00": [unit(KWD, 95, 40), unit(KWE, 95, 110, 60)] },
      offers,
      fogp,
    );

    expect(day.data).toEqual([["2026-12-18T00:00:00", 0, 60]]);
    expect(day.energy[KWE]).toEqual({ price: 0, release: 0, other: 5 });
  });

  it("uses its point of connection's price for a unit left out of an interval, as it was at 0MW", () => {
    const day = calculateCurtailment(
      "2026-12-18",
      {
        "2026-12-18T00:00:00": [{ p: "NMA0331", l: 3, g: 0, c: 0.005 }],
        // no record for the point of connection either, so its price isn't known
        "2026-12-18T00:05:00": [],
      },
      { "1": { [WHL]: [{ tranche: 1, megawatts: 58, price: 0.01 }] } },
      { "1": { [WHL]: 30 } },
    );

    expect(day.data).toEqual([
      ["2026-12-18T00:00:00", 30],
      ["2026-12-18T00:05:00", 0],
    ]);
  });

  it("is never more than the unit offered", () => {
    const day = calculateCurtailment(
      "2026-12-18",
      { "2026-12-18T00:00:00": [unit(WHL, 0.005, 0)] },
      { "1": { [WHL]: [{ tranche: 1, megawatts: 20, price: 0.01 }] } },
      { "1": { [WHL]: 30 } },
    );

    expect(day.data).toEqual([["2026-12-18T00:00:00", 20]]);
  });

  it("only has the units with a forecast of generation potential, and only counts them in periods they give one", () => {
    const day = calculateCurtailment(
      "2026-12-18",
      {
        "2026-12-18T00:00:00": [unit(KWD, 1, 5), unit("BEN2202 BEN0", 1, 50, 20)],
        "2026-12-18T00:30:00": [unit(KWD, 1, 5)],
      },
      { "1": { [KWD]: KWD_OFFER }, "2": { [KWD]: KWD_OFFER } },
      { "1": { [KWD]: 20 } },
    );

    expect(day.series).toEqual([KWD]);
    expect(day.data).toEqual([
      ["2026-12-18T00:00:00", 15],
      ["2026-12-18T00:30:00", 0],
    ]);
  });

  it("uses an interval's last run, and each interval's own trading period", () => {
    const day = calculateCurtailment(
      "2026-12-18",
      {
        // RTD was run again for the interval, after the price fell
        "2026-12-18T00:25:00": [unit(KWD, 20, 30), unit(KWD, 1, 30, 5)],
        "2026-12-18T00:30:00": [unit(KWD, 1, 5)],
      },
      { "1": { [KWD]: KWD_OFFER }, "2": { [KWD]: KWD_OFFER } },
      { "1": { [KWD]: 30 }, "2": { [KWD]: 41 } },
    );

    expect(day.data).toEqual([
      ["2026-12-18T00:25:00", 25],
      ["2026-12-18T00:30:00", 36],
    ]);
    expect(day.energy[KWD]).toEqual({ price: 5.083, release: 0, other: 0 });
  });

  it("has nothing for a day without forecasts", () => {
    expect(
      calculateCurtailment("2026-12-18", { "2026-12-18T00:00:00": [unit(KWD, 1, 5)] }, {}, {}),
    ).toEqual({ date: "2026-12-18", series: [], data: [["2026-12-18T00:00:00"]], energy: {} });
  });
});

describe("atDispatchedTimes", () => {
  const energy = {};

  it("puts each interval's curtailment at the next, and the day before's last at midnight", () => {
    const dayBefore = {
      date: "2026-12-17",
      series: [WHL, KWD],
      data: [
        ["2026-12-17T23:50:00", 1, 2],
        ["2026-12-17T23:55:00", 3, 4],
      ] as [string, ...number[]][],
      energy,
    };
    const day = {
      date: "2026-12-18",
      series: [KWD, KWE],
      data: [
        // the rest of the day left out
        ["2026-12-18T00:00:00", 5, 6],
        ["2026-12-18T23:55:00", 7, 8],
      ] as [string, ...number[]][],
      energy,
    };

    expect(atDispatchedTimes(day, dayBefore).data).toEqual([
      // Kaiwera Downs' 4MW, and none for KWE, which wasn't in the day before's series
      ["2026-12-18T00:00:00", 4, 0],
      ["2026-12-18T23:55:00", 5, 6],
    ]);
  });

  it("puts an interval's curtailment at the next interval the day has", () => {
    const day = {
      date: "2026-12-18",
      series: [KWD],
      // EMI's file for the day has no 03:45
      data: [
        ["2026-12-18T03:35:00", 1],
        ["2026-12-18T03:40:00", 2],
        ["2026-12-18T03:50:00", 3],
        ["2026-12-18T03:55:00", 4],
      ] as [string, ...number[]][],
      energy,
    };

    expect(atDispatchedTimes(day, null).data).toEqual([
      ["2026-12-18T03:40:00", 1],
      ["2026-12-18T03:50:00", 2],
      ["2026-12-18T03:55:00", 3],
    ]);
  });

  it("starts at the day's second interval without the day before", () => {
    const day = {
      date: "2026-12-18",
      series: [KWD],
      data: [
        ["2026-12-18T00:00:00", 5],
        ["2026-12-18T00:05:00", 6],
      ] as [string, ...number[]][],
      energy,
    };

    expect(atDispatchedTimes(day, null).data).toEqual([["2026-12-18T00:05:00", 5]]);
  });
});
