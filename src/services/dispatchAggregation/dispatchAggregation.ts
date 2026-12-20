import {
  AggregateDataPoint,
  AggregateResolution,
  DispatchAggregate,
  DispatchAggregateTimeseries,
  NodeEnergy,
} from "../../models/dispatchAggregate";
import { HistoricalDispatchRecord } from "../../models/historicalDispatchRecord";
import { Timeseries } from "../../models/timeseries";

const ONE_DAY_IN_MS = 24 * 60 * 60 * 1000;

const nzDateTimeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "Pacific/Auckland",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/**
 * Calculates the energy (MWh) generated/consumed by each node over a trading day.
 *
 * The daily dispatch files have two kinds of missing data:
 * - whole intervals missing from the file (gaps) - these are filled by averaging the intervals we do have
 * - a node missing from an interval that other nodes are present in - RTD omits nodes that are at zero, so these count as 0MW
 *
 * Some intervals contain more than one RTD run (and on the day daylight saving ends, the repeated hour
 * shares the same timestamp because the stored timestamps don't have a UTC offset), so each interval is
 * weighted by the number of runs it contains.
 */
export function calculateDailyEnergy(
  date: string,
  intervals: Record<string, HistoricalDispatchRecord[]>,
): AggregateDataPoint {
  const generation = new Map<string, number>();
  const load = new Map<string, number>();
  let samples = 0;

  for (const records of Object.values(intervals)) {
    const runsByNode = new Map<string, number>();

    for (const record of records) {
      generation.set(record.p, (generation.get(record.p) ?? 0) + +record.g);
      load.set(record.p, (load.get(record.p) ?? 0) + +record.l);
      runsByNode.set(record.p, (runsByNode.get(record.p) ?? 0) + 1);
    }

    let runs = 0;
    for (const count of runsByNode.values()) {
      runs = Math.max(runs, count);
    }
    samples += runs;
  }

  const hours = hoursInNzDay(date);
  const nodes = {} as Record<string, NodeEnergy>;

  if (samples > 0) {
    for (const [node, totalGeneration] of generation) {
      nodes[node] = {
        g: round((totalGeneration / samples) * hours),
        l: round((load.get(node)! / samples) * hours),
      };
    }
  }

  return {
    from: date,
    to: date,
    nodes,
  };
}

/**
 * Calculates the energy (MWh) generated/consumed by each node on a day from the live dispatch, for the days that haven't
 * had their daily dispatch file published yet.
 *
 * The live dispatch regularly misses intervals, so like calculateDailyEnergy they're filled by averaging the intervals
 * we do have. A day still in progress (today) is only counted up to the end of its latest interval, so it's the energy
 * so far rather than a projection for the whole day.
 *
 * The timeseries only has each node's net MW, so it's counted as generation when positive and load when negative.
 */
export function calculateLiveDayEnergy(
  date: string,
  day: Timeseries,
  inProgress: boolean,
): AggregateDataPoint {
  const rows = day.data;
  const hours =
    inProgress && rows.length > 0
      ? hoursToEndOfInterval(date, rows[rows.length - 1][0])
      : hoursInNzDay(date);
  const nodes = {} as Record<string, NodeEnergy>;

  day.series.forEach((node, column) => {
    let generation = 0;
    let load = 0;
    for (const row of rows) {
      generation += Math.max(row[column + 1], 0);
      load += Math.max(-row[column + 1], 0);
    }

    // most nodes are at 0MW all day, and the daily dispatch files leave them out
    if (generation > 0 || load > 0) {
      nodes[node] = {
        g: round((generation / rows.length) * hours),
        l: round((load / rows.length) * hours),
      };
    }
  });

  return {
    from: date,
    to: date,
    nodes,
  };
}

export function sumDataPoints(
  from: string,
  to: string,
  dataPoints: AggregateDataPoint[],
): AggregateDataPoint {
  const nodes = {} as Record<string, NodeEnergy>;

  for (const dataPoint of dataPoints) {
    for (const [node, energy] of Object.entries(dataPoint.nodes)) {
      const existing = nodes[node] ?? { g: 0, l: 0 };
      nodes[node] = {
        g: existing.g + energy.g,
        l: existing.l + energy.l,
      };
    }
  }

  for (const [node, energy] of Object.entries(nodes)) {
    nodes[node] = { g: round(energy.g), l: round(energy.l) };
  }

  return { from, to, nodes };
}

// sums a year's monthly data points into its calendar quarters (January to March and so on), each from its first day.
// a quarter only has the months there's data for, e.g. 1997's third quarter only has August and September
export function sumQuarters(monthly: DispatchAggregate): DispatchAggregate {
  const quarters = new Map<string, AggregateDataPoint[]>();
  for (const month of monthly.data) {
    const { from } = getQuarterBounds(month.from);
    quarters.set(from, [...(quarters.get(from) ?? []), month]);
  }
  return {
    data: [...quarters].map(([from, months]) =>
      sumDataPoints(from, getQuarterBounds(from).to, months),
    ),
  };
}

// the calendar quarter a date (e.g. 2026-11-14) is in, e.g. 2026-10-01 to 2026-12-31
export function getQuarterBounds(date: string): { from: string; to: string } {
  const year = date.slice(0, 4);
  const firstMonth = Math.floor((+date.slice(5, 7) - 1) / 3) * 3 + 1;
  return {
    from: `${year}-${String(firstMonth).padStart(2, "0")}-01`,
    to: getMonthBounds(`${year}-${String(firstMonth + 2).padStart(2, "0")}`).to,
  };
}

// replaces the data point for the same period (if there is one), keeping the data points in order
export function upsertDataPoint(
  aggregate: DispatchAggregate,
  dataPoint: AggregateDataPoint,
): DispatchAggregate {
  const data = aggregate.data.filter((item) => item.from !== dataPoint.from);
  data.push(dataPoint);
  data.sort((a, b) => a.from.localeCompare(b.from));
  return { data };
}

// converts a stored aggregate to the same shape as the other dispatch timeseries. nodePrefixes optionally
// limits the series to nodes starting with any of them (e.g. HLY2201 for all of Huntly's units)
export function toTimeseries(
  aggregate: DispatchAggregate,
  nodePrefixes: string[] = [],
): DispatchAggregateTimeseries {
  const nodes = new Set<string>();
  for (const dataPoint of aggregate.data) {
    for (const node in dataPoint.nodes) {
      nodes.add(node);
    }
  }

  const series = [...nodes]
    .filter(
      (node) => nodePrefixes.length === 0 || nodePrefixes.some((prefix) => node.startsWith(prefix)),
    )
    .sort();

  // a node with no data for a period didn't generate or consume anything, so is 0
  const data = aggregate.data.map((dataPoint): [string, ...number[]] => [
    dataPoint.from,
    ...series.map((node) => {
      const energy = dataPoint.nodes[node];
      return energy ? round(energy.g - energy.l) : 0;
    }),
  ]);

  return { series, data };
}

// the HVDC's aggregates are stored the same way, under their own prefix (see HVDC_AGGREGATE_PREFIX)
export function getAggregateKey(
  resolution: AggregateResolution,
  period: string,
  prefix = "aggregate",
): string {
  return resolution === "annual" ? `${prefix}-annual` : `${prefix}-${resolution}-${period}`;
}

// the number of hours in a NZ trading day: 23 when daylight saving starts, 25 when it ends, otherwise 24
export function hoursInNzDay(date: string): number {
  // 12:00 UTC is 00:00/01:00 the following day in NZ, which is always before the 02:00/03:00 daylight saving changeover
  const middayUtc = parseDate(date) + ONE_DAY_IN_MS / 2;
  const startOffset = getNzOffsetMinutes(middayUtc - ONE_DAY_IN_MS);
  const endOffset = getNzOffsetMinutes(middayUtc);
  return 24 + (startOffset - endOffset) / 60;
}

// the hours from the start of a trading day to the end of the 5 minute interval starting at timestamp (an NZ time
// without an offset, e.g. 2026-10-12T13:05:00). the clock is an hour off from 03:00 on the days daylight saving
// starts and ends (the repeated hour's intervals share timestamps, so only its first occurrence is counted)
export function hoursToEndOfInterval(date: string, timestamp: string): number {
  const [hour, minute] = timestamp.slice(11, 16).split(":").map(Number) as [number, number];
  const clockHours = hour + (minute + 5) / 60;
  return hour >= 3 ? clockHours + hoursInNzDay(date) - 24 : clockHours;
}

// when each of a trading day's first n periods starts, in NZ time without an offset as the daily dispatch files have it
// (e.g. 2026-10-12T00:30:00). periods are the half hours since midnight, so on the day daylight saving ends, the
// repeated hour's periods start at the same times as the hour before them
export function getTradingPeriodStarts(date: string, periods: number): string[] {
  // 12:00 UTC the day before is 00:00/01:00 on the day in NZ, which is before the 02:00/03:00 daylight saving changeover
  const midnight =
    parseDate(date) - getNzOffsetMinutes(parseDate(date) - ONE_DAY_IN_MS / 2) * 60000;

  return Array.from({ length: periods }, (_, period) => {
    const start = midnight + (period * ONE_DAY_IN_MS) / 48;
    return new Date(start + getNzOffsetMinutes(start) * 60000).toISOString().slice(0, 19);
  });
}

export function getNzOffsetMinutes(instant: number): number {
  const parts = nzDateTimeFormat.formatToParts(new Date(instant));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    +parts.find((part) => part.type === type)!.value;
  const nzWallClockAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
  );
  return (nzWallClockAsUtc - instant) / 60000;
}

// ISO 8601 week (Monday to Sunday) - weeks that span new year belong to the year that contains their Thursday
export function getIsoWeek(date: string): { year: string; from: string; to: string } {
  const day = parseDate(date);
  const daysSinceMonday = (new Date(day).getUTCDay() + 6) % 7;
  const monday = day - daysSinceMonday * ONE_DAY_IN_MS;
  const thursday = monday + 3 * ONE_DAY_IN_MS;
  const year = new Date(thursday).getUTCFullYear();

  return {
    year: `${year}`,
    from: formatDate(monday),
    to: formatDate(monday + 6 * ONE_DAY_IN_MS),
  };
}

// month is in the format 2026-10
export function getMonthBounds(month: string): { from: string; to: string } {
  const [year, monthNumber] = month.split("-").map(Number) as [number, number];
  return {
    from: `${month}-01`,
    to: formatDate(Date.UTC(year, monthNumber, 0)),
  };
}

export function getDatesBetween(from: string, to: string): string[] {
  const dates = [] as string[];
  for (let day = parseDate(from); day <= parseDate(to); day += ONE_DAY_IN_MS) {
    dates.push(formatDate(day));
  }
  return dates;
}

// dates are in the format 2026-10-08, and are treated as calendar dates (no timezone)
function parseDate(date: string): number {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return Date.UTC(year, month - 1, day);
}

function formatDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
