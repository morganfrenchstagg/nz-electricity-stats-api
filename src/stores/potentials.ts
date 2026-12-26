import { env } from "cloudflare:workers";
import { DayPotentials } from "../services/curtailment/caseFile";
import { getWriteTimes } from "./writeTimes";

/**
 * How what the market system took each intermittent unit's potential to be is stored, in the dispatch bucket: a file for
 * each day (e.g. potential-20261220). Days are NZ dates like 2026-12-20.
 */

const PREFIX = "potential-";

const dayKey = (date: string) => PREFIX + date.replace(/-/g, "");

export async function savePotentials(date: string, potentials: DayPotentials) {
  await env.dispatch.put(dayKey(date), JSON.stringify(potentials));
}

// null when the day's case files haven't been read, or EMI doesn't have them
export async function readPotentials(date: string): Promise<DayPotentials | null> {
  const file = await env.dispatch.get(dayKey(date));
  return file ? await file.json<DayPotentials>() : null;
}

// when each day's was written (ms since epoch), by day
export function getPotentialsWriteTimes(): Promise<Map<string, number>> {
  return getWriteTimes(PREFIX);
}
