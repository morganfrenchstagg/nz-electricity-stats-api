import { RealTimeDispatch } from "../../models/realTimeDispatch";
import { LiveTail, Timeseries } from "../../models/timeseries";

// how many of a day's latest intervals the live tail keeps: an hour of them, enough for clients that are up to date
// (or a few intervals behind) to be answered from it rather than the whole day
export const LIVE_TAIL_INTERVALS = 12;

// adds the dispatch's interval to the timeseries
export function generateTimeseries(
  existingTimeseries: Timeseries,
  rtdData: RealTimeDispatch[],
): Timeseries {
  if (
    rtdData.length === 0 ||
    existingTimeseries.data.some((row: any[]) => row[0] === rtdData[0].FiveMinuteIntervalDatetime)
  ) {
    return existingTimeseries;
  }
  const timestamp = rtdData[0].FiveMinuteIntervalDatetime;

  // new nodes go after the existing ones, so the existing rows' columns never move, even if EMI lists the nodes in a
  // different order. the rows from before a node appeared only need 0s adding for it
  const series = [...existingTimeseries.series];
  const columns = new Map(series.map((node, index) => [node, index + 1]));
  for (const item of rtdData) {
    if (!columns.has(item.PointOfConnectionCode)) {
      series.push(item.PointOfConnectionCode);
      columns.set(item.PointOfConnectionCode, series.length);
    }
  }

  // nodes missing from this interval (e.g. ones that have been removed) are 0
  const row: any[] = [timestamp, ...series.map(() => 0)];
  const pricingRow: any[] = [timestamp, ...series.map(() => 0)];
  for (const item of rtdData) {
    const column = columns.get(item.PointOfConnectionCode)!;
    row[column] = item.SPDGenerationMegawatt - item.SPDLoadMegawatt;
    pricingRow[column] = item.DollarsPerMegawattHour;
  }

  const width = series.length + 1;
  const data = existingTimeseries.data.map((existingRow: any[]) => padRow(existingRow, width));
  // timeseries from before prices were added don't have them, so they're 0
  const pricing = existingTimeseries.data.map((existingRow: any[], index: number) =>
    padRow(existingTimeseries.pricing?.[index] ?? [existingRow[0]], width),
  );

  data.push(row);
  pricing.push(pricingRow);

  return {
    series,
    data,
    pricing,
  };
}

// adds 0s for the nodes added since the row, which weren't dispatched then. rows that are already full width are
// returned as they are, so a sync without new nodes doesn't copy them
function padRow(row: any[], width: number): any[] {
  return row.length < width
    ? [...row, ...Array.from({ length: width - row.length }, () => 0)]
    : row;
}

// keeps only the rows after `since`. timestamps are all NZ times in the same format (e.g. 2026-10-14T22:00:00), so
// they can be compared as strings
export function filterTimeseriesSince(timeseries: Timeseries, since: string): Timeseries {
  return {
    series: timeseries.series,
    data: timeseries.data.filter((row: any[]) => row[0] > since),
    pricing: timeseries.pricing.filter((row: any[]) => row[0] > since),
  };
}

// a day's last few intervals, with the day's nodes, so they line up with the whole day's rows
export function toLiveTail(
  day: Timeseries,
  date: string,
  intervals = LIVE_TAIL_INTERVALS,
): LiveTail {
  return {
    date,
    series: day.series,
    data: day.data.slice(-intervals),
    pricing: day.pricing.slice(-intervals),
  };
}

// whether the tail has every row of the date after `since`: it's for the date, and either has the whole day so far or
// starts at or before since
export function liveTailCovers(tail: LiveTail, date: string, since: string): boolean {
  return (
    tail.date === date &&
    tail.data.length > 0 &&
    (tail.data.length < LIVE_TAIL_INTERVALS || since >= tail.data[0][0])
  );
}
