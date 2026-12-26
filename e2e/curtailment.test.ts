import { describe, expect, it } from "vitest";
import { periodFile, zip } from "../src/testing/caseFiles";
import { CRON, useWorker } from "./harness";

const worker = useWorker();

const EMI_LISTING_URL =
  "https://emidatasets.blob.core.windows.net/publicdata?restype=container&comp=list";
const EMI_FILES_URL = "https://emidatasets.blob.core.windows.net/publicdata/";

// the first day there's curtailment for, so the curtailment sync starts at it
const DISPATCH_FILE =
  "Datasets/Wholesale/DispatchAndPricing/NodalPricesAndVolumes/2023/20230801_DispatchNodalPricesAndVolumes.csv";
const OFFERS_FILE = "Datasets/Wholesale/BidsAndOffers/Offers/2023/20230801_Offers.csv";
const CASE_FILE = "Datasets/Wholesale/DispatchAndPricing/CaseFiles/RTD/2023/20230801/MSS_1_0X.ZIP";

const csv = (...rows: string[]) => new TextEncoder().encode(rows.join("\r\n") + "\r\n");

// EMI's datasets, which answer requests for part of a file
function fakeEmiDatasets(files: Record<string, Uint8Array<ArrayBuffer>>) {
  worker.upstreams.on(EMI_FILES_URL, (request) => {
    const contents = files[request.url.slice(EMI_FILES_URL.length)]!;
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("Range") ?? "");
    return range
      ? new Response(contents.slice(+range[1]!, +range[2]! + 1), { status: 206 })
      : new Response(contents);
  });
  worker.upstreams.on(EMI_LISTING_URL, (request) => {
    const prefix = new URL(request.url).searchParams.get("prefix")!;
    const blobs = Object.entries(files)
      .filter(([name]) => name.startsWith(prefix))
      .map(
        ([name, contents]) =>
          `<Blob><Name>${name}</Name><Url>${EMI_FILES_URL}${name}</Url><Properties>` +
          "<Last-Modified>Wed, 02 Aug 2023 01:00:00 GMT</Last-Modified>" +
          `<Content-Length>${contents.length}</Content-Length></Properties></Blob>`,
      );
    return new Response(
      `<EnumerationResults><Blobs>${blobs.join("")}</Blobs><NextMarker /></EnumerationResults>`,
    );
  });
}

describe("the curtailment sync", () => {
  it("serves a day's curtailment from its dispatch, offers and what its RTD case files have units' potential as", async () => {
    fakeEmiDatasets({
      // held at 139.7MW with its offers priced in, which doesn't show it's curtailed
      [DISPATCH_FILE]: csv(
        "IntervalDateTime,PointOfConnectionCode,UnitCode,DollarsPerMegawattHour,LoadMegawatts,InitialMegawatts,GenerationMegawatts",
        "2023-08-01T00:00:00.000+12:00,LTN2201,TUR0,2,0,139.7,139.7",
        "2023-08-01T00:05:00.000+12:00,LTN2201,TUR0,2,0,139.7,139.7",
      ),
      [OFFERS_FILE]: csv(
        "TradingDate,TradingPeriod,PointOfConnection,Unit,ProductType,ProductClass,UTCSubmissionDate,UTCSubmissionTime,SubmissionOrder,IsLatestYesNo,Tranche,ForecastOfGenerationPotentialMegawatts,Megawatts,DollarsPerMegawattHour",
        "2023-08-01,1,LTN2201,TUR0,Energy,Injection,2023-07-31,10:00:00,1,Y,1,178.8,221.4,0.01",
      ),
      [CASE_FILE]: await zip({
        "MSS_1_0X.SPDSOLVED": "solved",
        "MSS_1_0X.PERIOD": periodFile("01-AUG-2023 00:00", { "LTN2201 TUR0": 178.8 }),
      }),
    });

    await worker.runCron(CRON.dailyDispatch);
    await worker.runCron(CRON.potentials);
    await worker.runCron(CRON.dispatchedBackfill);
    await worker.runCron(CRON.offers);
    await worker.runCron(CRON.fogpBackfill);
    await worker.runCron(CRON.curtailment);

    const response = await worker.fetch("/v1/curtailment/2023-08-01");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      date: "2023-08-01",
      series: ["LTN2201 TUR0"],
      data: [["2023-08-01T00:05:00", 39.1]],
      energy: { "LTN2201 TUR0": { price: 0, release: 0, other: 3.258 } },
    });
  });
});
