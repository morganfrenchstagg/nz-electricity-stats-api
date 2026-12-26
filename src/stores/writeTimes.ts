import { env } from "cloudflare:workers";
import { toIsoDate } from "../services/nzDateTime";

/**
 * When each day's file in the dispatch bucket was written (ms since epoch), by day (e.g. 2026-10-14), for the files with
 * a prefix and then the day (e.g. dispatch-20261014). Only the days after the given one, or every one.
 */
export async function getWriteTimes(prefix: string, after?: string): Promise<Map<string, number>> {
  const writeTimes = new Map<string, number>();
  let cursor: string | undefined;

  do {
    const listing = await env.dispatch.list({
      prefix,
      startAfter: after && prefix + after.replace(/-/g, ""),
      cursor,
    });
    for (const object of listing.objects) {
      writeTimes.set(toIsoDate(object.key.slice(prefix.length)), object.uploaded.getTime());
    }
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);

  return writeTimes;
}
