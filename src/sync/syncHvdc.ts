import { env } from "cloudflare:workers";
import { fetchHvdcFromEm6 } from "../clients/em6Api";
import { HvdcTimeseries } from "../models/hvdc";
import { mergeHvdc, splitHvdcByDate, toHvdcTimeseries } from "../services/hvdc/hvdc";

// em6's half hours on each NZ date, kept as em6's window moves past them (e.g. hvdc-em6-20261028)
export const EM6_HVDC_DAY_PREFIX = "hvdc-em6-";

// stores the HVDC's flows and limits from em6, which has the last day and adds a half hour every half hour, adding them
// to each day's (see syncHvdcHistory). it runs with the dispatch sync, so it logs rather than throws when em6 is
// unavailable, keeping the HVDC it got
export async function syncHvdc() {
  console.log("Syncing HVDC");
  try {
    const timeseries = toHvdcTimeseries(await fetchHvdcFromEm6());
    if (!(await saveEm6Days(timeseries))) {
      console.log("No new HVDC from em6");
    }
  } catch (e) {
    console.error("Failed to sync HVDC from em6, keeping the cached HVDC", e);
  }
}

// adds em6's latest half hours to each of its dates' (e.g. 2026-10-28), returning whether any of them changed
async function saveEm6Days(timeseries: HvdcTimeseries): Promise<boolean> {
  const changed = await Promise.all(
    [...splitHvdcByDate(timeseries)].map(async ([date, day]) => {
      const stored = await (await env.dispatch.get(getEm6DayKey(date)))?.text();
      const merged = mergeHvdc(stored ? (JSON.parse(stored) as HvdcTimeseries) : null, day);
      const json = JSON.stringify(merged);

      // em6 only adds a half hour every half hour, so most syncs don't change anything
      if (json === stored) {
        return false;
      }
      await env.dispatch.put(getEm6DayKey(date), json);
      return true;
    }),
  );
  return changed.includes(true);
}

// e.g. 2026-10-28 => hvdc-em6-20261028
function getEm6DayKey(date: string): string {
  return EM6_HVDC_DAY_PREFIX + date.replace(/-/g, "");
}
