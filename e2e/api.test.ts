import { describe, expect, it } from "vitest";
import { EMI_RTD_URL } from "./fixtures";
import { SECRETS, useWorker } from "./harness";

const worker = useWorker();

describe("the API over HTTP", () => {
  it("responds OK at the root and to ping", async () => {
    const root = await worker.fetch("/");
    expect(root.status).toBe(200);

    const ping = await worker.fetch("/ping");
    expect(await ping.text()).toBe("pong");
  });

  it("returns the generators, cached for a day and linking to the attribution", async () => {
    const response = await worker.fetch("/v1/generators");

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("max-age=86400");
    expect(response.headers.get("Link")).toBe('</v1/attribution>; rel="license"');
    const generators = (await response.json()) as { name: string; units: { node: string }[] }[];
    expect(generators.find((generator) => generator.name === "Huntly")?.units).toContainEqual(
      expect.objectContaining({ node: "HLY2201 HLY5" }),
    );
  });

  it("credits each data source", async () => {
    const response = await worker.fetch("/v1/attribution");
    const { sources } = (await response.json()) as { sources: { endpoints: string[] }[] };

    expect(sources.flatMap((source) => source.endpoints)).toContain("/v1/dispatch");
  });

  it("allows requests from any origin", async () => {
    const preflight = await worker.fetch("/v1/generators", {
      method: "OPTIONS",
      headers: { Origin: "https://example.com", "Access-Control-Request-Method": "GET" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const response = await worker.fetch("/v1/substations", {
      headers: { Origin: "https://example.com" },
    });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("describes the routes in OpenAPI, with the server it was requested from", async () => {
    const url = await worker.url();
    const response = await worker.fetch(new URL("/openapi.json", url));
    const document = (await response.json()) as {
      openapi: string;
      servers: { url: string }[];
      paths: Record<string, unknown>;
    };

    expect(document.openapi).toMatch(/^3\.1\./);
    expect(document.servers).toEqual([{ url: url.origin }]);
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining(["/v1/generators", "/v1/dispatch/{date}", "/v1/outages"]),
    );
  });

  it("renders the docs with Swagger UI", async () => {
    const response = await worker.fetch("/docs");

    expect(response.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(await response.text()).toContain("/openapi.json");
  });

  it("rejects a date that isn't one, with a JSON message", async () => {
    const response = await worker.fetch("/v1/dispatch/yesterday");

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      message: expect.stringContaining("Invalid date"),
    });
  });

  it("has no dispatch for a day that hasn't happened", async () => {
    const response = await worker.fetch("/v1/dispatch/2999-01-01");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ message: "No data for this date" });
  });

  it("proxies EMI's real-time dispatch with the API key", async () => {
    const rtd = [
      {
        PointOfConnectionCode: "HLY2201 HLY5",
        FiveMinuteIntervalDatetime: "2026-10-14T21:55:00",
        SPDLoadMegawatt: 0,
        SPDGenerationMegawatt: 350,
        DollarsPerMegawattHour: 120.5,
      },
    ];
    worker.upstreams.on(EMI_RTD_URL, () => Response.json(rtd));

    const response = await worker.fetch("/v1/dispatch/rtd");

    expect(await response.json()).toEqual(rtd);
    const request = worker.upstreams.requests[0]!;
    expect(request.headers.get("Ocp-Apim-Subscription-Key")).toBe(SECRETS.EMI_API_KEY);
  });
});
