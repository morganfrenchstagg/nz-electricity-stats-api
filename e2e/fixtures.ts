// what the services the worker requests return, for the fakes in upstreams.ts to answer with. the worker runs on the
// real clock, so the dispatch is for the current interval rather than a fixed day

export const EMI_RTD_URL = "https://emi.azure-api.net/real-time-dispatch/";
export const EM6_HVDC_URL = "https://www.transpower.co.nz/em6/data/hvdc";
export const POCP_OUTAGES_URL = "https://api.transpower.co.nz/v2/so/api/pocp/guest/outages";

type NzTime = { year: number; month: number; day: number; hour: number; minute: number };

function toNzTime(date: Date): NzTime {
  const parts = new Intl.DateTimeFormat("en-NZ", {
    timeZone: "Pacific/Auckland",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    +parts.find((found) => found.type === type)!.value;

  return {
    year: part("year"),
    month: part("month"),
    day: part("day"),
    hour: part("hour"),
    minute: part("minute"),
  };
}

const pad = (value: number) => String(value).padStart(2, "0");

// the NZ time of the 5-minute interval now is in, as EMI's real-time dispatch has it, e.g. 2026-10-14T21:55:00. the
// dispatch sync doesn't ask EMI again until 5 minutes after it
export function currentInterval(now = new Date()): string {
  const { year, month, day, hour, minute } = toNzTime(now);
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute - (minute % 5))}:00`;
}

export type RtdNode = {
  node: string;
  generation?: number;
  load?: number;
  price: number;
};

// EMI's real-time dispatch for an interval
export function rtd(interval: string, nodes: RtdNode[]) {
  return nodes.map(({ node, generation = 0, load = 0, price }) => ({
    PointOfConnectionCode: node,
    FiveMinuteIntervalDatetime: interval,
    SPDLoadMegawatt: load,
    SPDGenerationMegawatt: generation,
    DollarsPerMegawattHour: price,
  }));
}

// em6's HVDC for the first 2 half hours of an NZ date (e.g. 2026-10-14), which em6 counts the months of from 0
export function em6Hvdc(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  const series = (first: number, second: number) => [
    [{ year, month: month! - 1, day, hour: 0, minute: 0 }, first],
    [{ year, month: month! - 1, day, hour: 0, minute: 30 }, second],
  ];

  return {
    last_import: Math.floor(Date.now() / 1000),
    data: {
      dcn_flow: series(675, 638),
      dcs_flow: series(0, 0),
      north_limit: series(1200, 1200),
      south_limit: series(-648, -658),
    },
  };
}

// a generation outage in Transpower's POCP, going on from yesterday to tomorrow
export function pocpOutage(outageBlock: string, mwattLost: number) {
  const ONE_DAY_IN_MS = 24 * 60 * 60 * 1000;
  return {
    outageBlock,
    mwattLost,
    mwattRemaining: 0,
    timeStart: new Date(Date.now() - ONE_DAY_IN_MS).toISOString(),
    timeEnd: new Date(Date.now() + ONE_DAY_IN_MS).toISOString(),
    planningStatus: "CONFIRMED",
    category: "GENERATION",
  };
}
