import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { createTestHarness } from "wrangler";
import { FakeUpstreams } from "./upstreams";

export const SECRETS = {
  EMI_API_KEY: "e2e-emi-api-key",
  SLACK_WEBHOOK_URL: "https://hooks.slack.test/services/e2e",
};

// the cron schedules in wrangler.json, by what each runs (see worker.ts)
export const CRON = {
  dispatch: "*/2 * * * *",
  dailyDispatch: "02 * * * *",
  potentials: "10,25,40,55 * * * *",
  fogpBackfill: "25 * * * *",
  dispatchedBackfill: "35 * * * *",
  offers: "45 * * * *",
  curtailment: "55 * * * *",
} as const;

/**
 * Runs the worker from wrangler.json in workerd, as `wrangler dev` does, for the tests in a file: bundled as it's
 * deployed, with local R2 and KV that are emptied after each test, and the services it requests faked by `upstreams`.
 */
export function useWorker() {
  const upstreams = new FakeUpstreams();
  const server = createTestHarness({
    root: fileURLToPath(new URL("..", import.meta.url)),
    workers: [{ configPath: "./wrangler.json", secrets: SECRETS }],
  });

  beforeAll(async () => {
    upstreams.install();
    await server.listen();
  });

  afterEach(async (context) => {
    // the worker's logs and what happened in the runtime leading up to the failure
    if (context.task.result?.state === "fail") {
      server.debug();
    }
    const unmatched = [...upstreams.unmatched];
    upstreams.reset();
    await server.reset();
    expect(unmatched, "requests the worker made that no fake upstream answered").toEqual([]);
  });

  afterAll(async () => {
    await server.close();
    upstreams.uninstall();
  });

  return {
    upstreams,

    // a request to the worker over HTTP, as a client would make it. a relative path is requested from the worker's URL
    fetch: server.fetch,

    // the worker's URL, which changes when its storage is emptied after each test
    url: async () => (await server.listen()).url,

    // runs the worker's scheduled handler for a cron schedule, as Cloudflare does when it's due
    async runCron(cron: string) {
      const result = await server.getWorker().scheduled({ cron, scheduledTime: new Date() });
      expect(result.outcome, `the scheduled handler for ${cron}`).toBe("ok");
    },
  };
}
