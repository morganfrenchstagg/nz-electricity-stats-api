import { describe, expect, it } from "vitest";
import { CRON, SECRETS, useWorker } from "./harness";
import {
  currentInterval,
  EM6_HVDC_URL,
  em6Hvdc,
  EMI_RTD_URL,
  POCP_OUTAGES_URL,
  pocpOutage,
  rtd,
  RtdNode,
} from "./fixtures";

const worker = useWorker();

// Huntly 5 is gas, Aratiatia hydro and OTA0221 Ōtāhuhu's grid exit point
const NODES: RtdNode[] = [
  { node: "HLY2201 HLY5", generation: 350, price: 120.5 },
  { node: "ARA2201 ARA0", generation: 60, price: 118 },
  { node: "OTA0221", load: 500, price: 125 },
];

type DayDispatch = {
  series: string[];
  data: (string | number)[][];
  pricing: (string | number | null)[][];
  hvdc: { series: string[]; data: (string | number)[][] };
  live: boolean;
};

// EMI, em6 and POCP as the dispatch sync requests them, with the dispatch for the current interval
function fakeDispatchSources(interval: string, nodes = NODES) {
  worker.upstreams.on(EMI_RTD_URL, () => Response.json(rtd(interval, nodes)));
  worker.upstreams.on(EM6_HVDC_URL, () => Response.json(em6Hvdc(interval.slice(0, 10))));
  worker.upstreams.on(POCP_OUTAGES_URL, () => Response.json({ items: [pocpOutage("HLY_5", 200)] }));
}

async function getDay(path: string): Promise<DayDispatch> {
  const response = await worker.fetch(path);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<DayDispatch>;
}

describe("the dispatch sync", () => {
  it("serves the real-time dispatch it gets from EMI as the day's live dispatch", async () => {
    const interval = currentInterval();
    const date = interval.slice(0, 10);
    fakeDispatchSources(interval);

    await worker.runCron(CRON.dispatch);

    const emiRequest = worker.upstreams.requestsTo(EMI_RTD_URL)[0]!;
    expect(emiRequest.headers.get("Ocp-Apim-Subscription-Key")).toBe(SECRETS.EMI_API_KEY);

    const response = await worker.fetch(`/v1/dispatch/${date}`);
    // cached until the next interval is due
    expect(response.headers.get("Cache-Control")).toMatch(/^max-age=\d+$/);
    const day = (await response.json()) as DayDispatch;

    expect(day.live).toBe(true);
    const column = (node: string) => day.series.indexOf(node) + 1;
    expect(day.data).toHaveLength(1);
    const row = day.data[0]!;
    expect(row[0]).toBe(interval);
    // generation less load
    expect(row[column("HLY2201 HLY5")]).toBe(350);
    expect(row[column("ARA2201 ARA0")]).toBe(60);
    expect(row[column("OTA0221")]).toBe(-500);
    expect(day.pricing[0]![column("OTA0221")]).toBe(125);

    expect(day.hvdc).toEqual({
      series: ["northFlow", "southFlow", "northLimit", "southLimit"],
      data: [
        [`${date}T00:00:00`, 675, 0, 1200, -648],
        [`${date}T00:30:00`, 638, 0, 1200, -658],
      ],
    });
  });

  it("only returns the intervals since the time asked for", async () => {
    const interval = currentInterval();
    const date = interval.slice(0, 10);
    fakeDispatchSources(interval);

    await worker.runCron(CRON.dispatch);

    const time = interval.slice(11);
    expect((await getDay(`/v1/dispatch/${date}?since=${time}`)).data).toEqual([]);
    expect((await getDay(`/v1/dispatch/${date}?since=00:00`)).data.map(([at]) => at)).toEqual(
      time === "00:00:00" ? [] : [interval],
    );
  });

  it("doesn't ask EMI again until the next interval is due", async () => {
    fakeDispatchSources(currentInterval());

    await worker.runCron(CRON.dispatch);
    await worker.runCron(CRON.dispatch);

    expect(worker.upstreams.requestsTo(EMI_RTD_URL)).toHaveLength(1);
  });

  it("maps POCP's outages to the units they take out", async () => {
    fakeDispatchSources(currentInterval());

    await worker.runCron(CRON.dispatch);

    const response = await worker.fetch("/v1/outages");
    expect(await response.json()).toEqual({
      "HLY2201 HLY5": [expect.objectContaining({ outageBlock: "HLY_5", mwattLost: 200 })],
    });
  });

  it("posts to Slack when a unit generates more than its capacity", async () => {
    fakeDispatchSources(currentInterval(), [
      ...NODES,
      // Huntly 6 is 46 MW
      { node: "HLY2201 HLY6", generation: 100, price: 120.5 },
    ]);
    worker.upstreams.on(SECRETS.SLACK_WEBHOOK_URL, () => new Response("ok"));

    await worker.runCron(CRON.dispatch);

    const slackRequest = worker.upstreams.requestsTo(SECRETS.SLACK_WEBHOOK_URL)[0]!;
    expect(slackRequest.method).toBe("POST");
    const { text } = (await slackRequest.json()) as { text: string };
    expect(text).toContain("`HLY2201 HLY6`");
  });

  it("keeps the HVDC it has when em6 is down", async () => {
    const interval = currentInterval();
    const date = interval.slice(0, 10);
    fakeDispatchSources(interval);
    await worker.runCron(CRON.dispatch);
    const before = await getDay(`/v1/dispatch/${date}?since=00:00`);

    worker.upstreams.on(EM6_HVDC_URL, () => new Response("unavailable", { status: 503 }));
    await worker.runCron(CRON.dispatch);

    expect(worker.upstreams.requestsTo(EM6_HVDC_URL)).toHaveLength(2);
    // a different URL from the request above, so it isn't served from the cache
    const after = await getDay(`/v1/dispatch/${date}?since=00:00:00`);
    expect(after.hvdc.data).toHaveLength(2);
    expect(after.hvdc).toEqual(before.hvdc);
  });

  it("still syncs the dispatch when POCP is down", async () => {
    const interval = currentInterval();
    fakeDispatchSources(interval);
    worker.upstreams.on(POCP_OUTAGES_URL, () => new Response("unavailable", { status: 503 }));

    await worker.runCron(CRON.dispatch);

    expect((await getDay(`/v1/dispatch/${interval.slice(0, 10)}`)).data).toHaveLength(1);
    expect(await (await worker.fetch("/v1/outages")).json()).toEqual({});
  });
});
