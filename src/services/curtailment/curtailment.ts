import { HistoricalDispatchRecord } from "../../models/historicalDispatchRecord";
import { tradingPeriodOf } from "./tradingPeriod";

type Tranche = { tranche: number; megawatts: number; price: number };

// a day's offers as the offers sync stores them: by trading period then unit, the tranches offering more than 0MW
export type DayOffers = Record<string, Record<string, Tranche[]>>;

// a day's forecasts of generation potential (MW) as the offers sync stores them, by trading period then unit
export type DayFogp = Record<string, Record<string, number>>;

/**
 * Why a unit was curtailed:
 * - price: it was held at the offers it priced under the nodal price, or partly dispatched in the tranche setting it
 * - release: the price is over its offers again, and the market system is stepping it back up to what it can generate
 *   (15MW each interval) rather than letting it straight there
 * - other: dispatched under what it was generating without its offers being why, e.g. a constraint
 */
export type CurtailmentCause = "price" | "release" | "other";

export type CurtailmentDay = {
  date: string; // YYYY-MM-DD
  series: string[]; // the units with a forecast of generation potential that day
  // [the interval's NZ time, then each unit's curtailment (MW)]. stored at each interval's start, and served at the next's
  // (see atDispatchedTimes)
  data: [string, ...number[]][];
  energy: Record<string, Record<CurtailmentCause, number>>; // each unit's curtailment over the day (MWh), by cause
};

// a nodal price within this of a tranche's price is that tranche setting it
const PRICE_TOLERANCE = 0.01;

// MW differences under this are rounding and SCADA noise rather than dispatch
const MW_TOLERANCE = 0.5;

const INTERVAL_HOURS = 5 / 60;

/**
 * How much more intermittent units (wind and solar) could have generated in each interval of a day than they were
 * dispatched to, and why they weren't.
 *
 * What a unit could have generated is its own forecast of generation potential (FOGP) for the trading period, but no
 * more than it offered. It's what the market system itself takes it to be while a unit's curtailed (otherwise it uses
 * what the unit's generating), and within ~1% of the market system's over the first week of December 2026 at Kaiwera
 * Downs, but it's still a forecast: over any one half hour it's often 10-15% out either way.
 *
 * A unit's curtailed when it's dispatched under what it's offered, and either
 * - its price is why: it's dispatched to at least what it offered under the nodal price
 * - it's being stepped back up: dispatched over what it's generating, with its offers priced in
 * - something else is: dispatched under what it's generating
 * Otherwise it's generating what it can, even under its forecast.
 *
 * A unit left out of an interval was at 0MW (EMI's files leave out units at 0MW initial and dispatched), with its point
 * of connection's price. When that's missing too, its price isn't known, and it isn't counted.
 */
export function calculateCurtailment(
  date: string,
  intervals: Record<string, HistoricalDispatchRecord[]>,
  offers: DayOffers,
  fogp: DayFogp,
): CurtailmentDay {
  const series = [...new Set(Object.values(fogp).flatMap(Object.keys))].sort();
  const energy = Object.fromEntries(
    series.map((unit) => [unit, { price: 0, release: 0, other: 0 }]),
  );
  const data: CurtailmentDay["data"] = [];

  for (const interval of Object.keys(intervals).sort()) {
    const tradingPeriod = String(tradingPeriodOf(interval));
    // an interval RTD was run again for has each run's records, the last one last
    const records = new Map(intervals[interval]!.map((record) => [record.p, record]));
    const row: [string, ...number[]] = [interval];

    for (const unit of series) {
      const curtailment = curtailmentOf(
        records.get(unit),
        records.get(unit.split(" ")[0]!)?.c,
        offers[tradingPeriod]?.[unit] ?? [],
        fogp[tradingPeriod]?.[unit],
      );
      row.push(round(curtailment?.megawatts ?? 0));
      if (curtailment) {
        energy[unit]![curtailment.cause] += curtailment.megawatts * INTERVAL_HOURS;
      }
    }

    data.push(row);
  }

  for (const causes of Object.values(energy)) {
    for (const cause of Object.keys(causes) as CurtailmentCause[]) {
      causes[cause] = round(causes[cause]);
    }
  }

  return { date, series, data, energy };
}

/**
 * A day's curtailment at the times its units were dispatched to be at: each interval's at the start of the next one,
 * beside what dispatch days have for each unit then (its MW at the start of that interval). The next one is the next
 * the day has, as EMI daily files leave out a few intervals a day, and a unit stays at what it was dispatched to until
 * it's dispatched again. Midnight's is the last interval of the day before, when there's curtailment for it, with its
 * units in the day's series. The energy is still the day's intervals'.
 */
export function atDispatchedTimes(
  day: CurtailmentDay,
  dayBefore: CurtailmentDay | null,
): CurtailmentDay {
  const lastBefore = dayBefore?.data.at(-1);
  let rows: CurtailmentDay["data"] = day.data;
  if (dayBefore && lastBefore) {
    const [interval, ...values] = lastBefore;
    const midnight = day.series.map((unit) => values[dayBefore.series.indexOf(unit)] ?? 0);
    rows = [[interval, ...midnight], ...day.data];
  }

  // the day's last interval is the next day's midnight
  const data = rows
    .slice(0, -1)
    .map(([, ...values], i) => [rows[i + 1]![0], ...values] as [string, ...number[]]);
  return { ...day, data };
}

function curtailmentOf(
  record: HistoricalDispatchRecord | undefined,
  pointOfConnectionPrice: number | string | undefined,
  tranches: Tranche[],
  forecast: number | undefined,
): { megawatts: number; cause: CurtailmentCause } | null {
  const price = record ? +record.c : pointOfConnectionPrice;
  if (forecast === undefined || price === undefined) {
    return null;
  }

  const initial = record ? +record.g : 0;
  const dispatched = record ? (record.d ?? initial) : 0;
  const offered = sum(tranches);
  const pricedIn = sum(tranches.filter((tranche) => tranche.price < +price - PRICE_TOLERANCE));

  const cause: CurtailmentCause | null =
    dispatched >= offered - MW_TOLERANCE
      ? null
      : dispatched >= pricedIn - MW_TOLERANCE
        ? "price"
        : dispatched > initial + MW_TOLERANCE
          ? "release"
          : dispatched < initial - MW_TOLERANCE
            ? "other"
            : null;

  const megawatts = Math.min(forecast, offered) - dispatched;
  return cause && megawatts > 0 ? { megawatts, cause } : null;
}

function sum(tranches: Tranche[]): number {
  return tranches.reduce((total, tranche) => total + tranche.megawatts, 0);
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
