import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { pruneLiveDays } from "./liveDispatchStore";

const day = JSON.stringify({ series: [], data: [], pricing: [] });

async function liveKeys() {
  return (await env.dispatch.list({ prefix: "live-dispatch-" })).objects.map(({ key }) => key);
}

describe("pruneLiveDays", () => {
  beforeEach(async () => {
    for (const key of [
      "live-dispatch-20261012",
      "live-dispatch-20261013",
      "live-dispatch-20261014",
      "live-dispatch-tail",
    ]) {
      await env.dispatch.put(key, day);
    }
  });

  it("deletes the live days EMI's files have replaced, once they've been aggregated", async () => {
    await env.dispatch.put("dispatch-20261012", "{}");
    await env.dispatch.put("dispatch-20261013", "{}");
    await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-12");

    await pruneLiveDays();

    // the 13th is kept until it's been aggregated, as the aggregates use its live day until then
    expect(await liveKeys()).toEqual([
      "live-dispatch-20261013",
      "live-dispatch-20261014",
      "live-dispatch-tail",
    ]);
  });

  it("keeps an aggregated day that EMI's file hasn't replaced", async () => {
    await env.dispatch_kv.put("latestAggregatedDispatchDate", "2026-10-13");

    await pruneLiveDays();

    expect(await liveKeys()).toHaveLength(4);
  });

  it("keeps every day before anything has been aggregated", async () => {
    await env.dispatch.put("dispatch-20261012", "{}");

    await pruneLiveDays();

    expect(await liveKeys()).toHaveLength(4);
  });
});
