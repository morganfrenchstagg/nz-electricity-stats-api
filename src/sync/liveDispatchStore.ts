import { env } from "cloudflare:workers";
import { RealTimeDispatch } from "../models/realTimeDispatch";
import { LiveTail, Timeseries } from "../models/timeseries";
import { generateTimeseries, toLiveTail } from "../services/timeseries/timeseries";
import { LATEST_AGGREGATED_DATE_KEY } from "./syncDispatchAggregates";

// each NZ day's intervals from the live dispatch (e.g. live-dispatch-20261014), until EMI's daily file for it replaces
// it. they're stored as /v1/dispatch/:date returns them, so a request only reads and filters one day
export const LIVE_DAY_PREFIX = "live-dispatch-";

// the current day's latest intervals (see toLiveTail), so a request for the intervals since one a client already has
// doesn't have to read the whole day
export const LIVE_TAIL_KEY = "live-dispatch-tail";

const LIVE_DAY_KEY = /^live-dispatch-(\d{4})(\d{2})(\d{2})$/;

// date is an NZ date, e.g. 2026-10-14 or 20261014
export function getLiveDayKey(date: string): string {
  return LIVE_DAY_PREFIX + date.replace(/-/g, "");
}

export async function readLiveDay(date: string): Promise<Timeseries | null> {
  const file = await env.dispatch.get(getLiveDayKey(date));
  return file ? ((await file.json()) as Timeseries) : null;
}

export async function readLiveTail(): Promise<LiveTail | null> {
  const file = await env.dispatch.get(LIVE_TAIL_KEY);
  return file ? ((await file.json()) as LiveTail) : null;
}

// adds the dispatch's interval to its day's file, starting the file if it's the day's first, and makes the tail from it
export async function saveLiveInterval(rtdData: RealTimeDispatch[]) {
  const date = rtdData[0].FiveMinuteIntervalDatetime.slice(0, 10);
  const day = await readLiveDay(date);
  const updated = generateTimeseries(day ?? { series: [], data: [], pricing: [] }, rtdData);
  // the day first, so the tail is never ahead of it
  await env.dispatch.put(getLiveDayKey(date), JSON.stringify(updated));
  await env.dispatch.put(LIVE_TAIL_KEY, JSON.stringify(toLiveTail(updated, date)));
}

// deletes the live days that EMI's file has replaced, once they've been aggregated from it (the aggregates use the
// live days until then)
export async function pruneLiveDays() {
  const latestAggregatedDate = await env.dispatch_kv.get(LATEST_AGGREGATED_DATE_KEY);
  if (!latestAggregatedDate) {
    return;
  }

  const listing = await env.dispatch.list({ prefix: LIVE_DAY_PREFIX });
  for (const { key } of listing.objects) {
    const match = LIVE_DAY_KEY.exec(key);
    if (!match || `${match[1]}-${match[2]}-${match[3]}` > latestAggregatedDate) {
      continue;
    }
    if (await env.dispatch.head(`dispatch-${match[1]}${match[2]}${match[3]}`)) {
      console.log(`Deleting ${key}, as EMI's file has replaced it`);
      await env.dispatch.delete(key);
    }
  }
}
