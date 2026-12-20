import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import { CRON, useWorker } from "./harness";
import {
  currentInterval,
  EM6_HVDC_URL,
  em6Hvdc,
  EMI_RTD_URL,
  POCP_OUTAGES_URL,
  rtd,
} from "./fixtures";

const worker = useWorker();

// an agent's MCP client, connected to the worker's MCP server
async function connect(): Promise<Client> {
  const client = new Client({ name: "e2e", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", await worker.url())));
  return client;
}

// the text of a tool's result
async function callTool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return (result.content as { type: string; text: string }[]).map((item) => item.text).join("\n");
}

describe("the MCP server", () => {
  it("lists its tools to a client", async () => {
    const client = await connect();

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "get_current_state",
      "get_curtailment",
      "get_day_profile",
      "get_energy",
      "get_generating_capacity",
      "get_offers",
      "get_outages",
      "get_prices",
      "search_generators",
    ]);
    await client.close();
  });

  it("finds generators", async () => {
    const client = await connect();

    const text = await callTool(client, "search_generators", { query: "Huntly" });

    expect(text).toContain("HLY2201 HLY5");
    await client.close();
  });

  it("answers from the dispatch the sync has stored", async () => {
    const interval = currentInterval();
    worker.upstreams.on(EMI_RTD_URL, () =>
      Response.json(
        rtd(interval, [
          { node: "HLY2201 HLY5", generation: 350, price: 120.5 },
          { node: "OTA0221", load: 500, price: 125 },
        ]),
      ),
    );
    worker.upstreams.on(EM6_HVDC_URL, () => Response.json(em6Hvdc(interval.slice(0, 10))));
    worker.upstreams.on(POCP_OUTAGES_URL, () => Response.json({ items: [] }));
    await worker.runCron(CRON.dispatch);
    const client = await connect();

    const text = await callTool(client, "get_current_state");

    expect(text).toContain(interval.slice(11, 16));
    expect(text).toMatch(/Gas\D+350/);
    await client.close();
  });
});
