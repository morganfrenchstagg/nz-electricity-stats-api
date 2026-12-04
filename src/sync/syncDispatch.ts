import { env } from "cloudflare:workers";
import { checkForMissingUnits } from "../services/missingUnits/missingUnitChecker";
import { fetchDataFromEmiApi } from "../clients/emiApi";
import { generateTimeseries, RECENT_INTERVALS } from "../services/timeseries/timeseries";
import { readLiveDay, saveLiveInterval, seedLiveDaysFromLegacy } from "./liveDispatchStore";
import { getOutageListFromPocp } from "../clients/pocpApi";
import { mapOutagesByUnit } from "../services/outageMapping/outageMapper";
import { getGenerators } from "../clients/generators";
import { Timeseries } from "../models/timeseries";
import { PocpOutage } from "../models/pocpOutage";
import { sendSlackMessage } from "../clients/slack";
import { checkForNewGenerationRecords } from "./syncGenerationRecords";
import {
  findUnitsOverCapacity,
  formatUnitsOverCapacityMessage,
} from "../services/overCapacity/overCapacityChecker";
import { RealTimeDispatch } from "../models/realTimeDispatch";
import { CheckpointMetadata } from "../models/checkpointMetadata";

export async function syncDispatch() {
  console.log("Syncing dispatch");
  const lastUpdated = await env.dispatch_kv.get("latestDispatchTime");
  console.log("Last updated dispatch time: " + lastUpdated);
  const lastUpdatedDate = lastUpdated ? new Date(JSON.parse(lastUpdated)) : null;

  const now = getNZDateTime();

  const diffMs = lastUpdatedDate ? now.getTime() - lastUpdatedDate.getTime() : Infinity;
  const diffMinutes = diffMs / 1000 / 60;

  if (lastUpdatedDate && diffMinutes <= 5) {
    console.log(`skipping sync`);
    return;
  }

  const response = await fetchDataFromEmiApi();
  if (response.status === 200) {
    const data = (await response.json()) as any[];
    const lastUpdatedRtd = data[0].FiveMinuteIntervalDatetime;

    console.log("Latest dispatch time from EMI RTD API: " + lastUpdatedRtd);

    if (`"${lastUpdatedRtd}"` === lastUpdated) {
      console.log("Data is up to date, skipping writing to R2");
      return;
    }

    const date = lastUpdatedRtd.slice(0, 10);
    const [existingTimeseries, liveDay] = await Promise.all([
      env.dispatch.get("timeseries"),
      readLiveDay(date),
    ]);

    const existingTimeseriesJson = (
      existingTimeseries ? await existingTimeseries.json() : { series: [], data: [] }
    ) as Timeseries;

    const day =
      liveDay ??
      (existingTimeseries ? await seedLiveDaysFromLegacy(existingTimeseriesJson, date) : null);

    // the 3-day timeseries is only for /v1/dispatch/recent, until it's removed
    const timeseries = generateTimeseries(existingTimeseriesJson, data, RECENT_INTERVALS);
    await Promise.all([
      env.dispatch.put("timeseries", JSON.stringify(timeseries)),
      saveLiveInterval(data, day),
    ]);
    const metadata: CheckpointMetadata = { updatedAt: Date.now() };
    await env.dispatch_kv.put("latestDispatchTime", JSON.stringify(lastUpdatedRtd), { metadata });
    await env.dispatch_kv.put("latestDispatch", JSON.stringify(data));

    await checkForMissingUnitsAndNotify(data);
    await checkForNewGenerationRecords(data);
    await checkForUnitsOverCapacityAndNotify(data);
  }

  let outageList: PocpOutage[];
  try {
    outageList = await getOutageListFromPocp();
  } catch (e) {
    console.error("Failed to fetch outages from POCP, keeping cached outages", e);
    return;
  }
  const generators = await getGenerators();
  const outagesByUnit = mapOutagesByUnit(outageList, generators);
  await env.dispatch_kv.put("latestOutages", JSON.stringify(outagesByUnit));
}

function getNZDateTime(): Date {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Pacific/Auckland" }));
}

async function checkForMissingUnitsAndNotify(lastDispatch: any[]) {
  const missingUnitResponse = await checkForMissingUnits(
    lastDispatch.map((item) => item.PointOfConnectionCode) as string[],
  );

  const previousMissingUnitResponse = await env.dispatch_kv.get("missingUnit");
  if (previousMissingUnitResponse) {
    const previousMissingUnitJson = JSON.parse(previousMissingUnitResponse);
    if (!deepEqual(missingUnitResponse, previousMissingUnitJson)) {
      console.log("Missing units not equal, will notify!");
      await sendMissingUnitsToSlack(missingUnitResponse);
    }
  }

  await env.dispatch_kv.put("missingUnit", JSON.stringify(missingUnitResponse));
}

// each unit is only alerted once, until its capacity in the generator list is changed (e.g. if it's raised, but the
// unit still goes over it)
async function checkForUnitsOverCapacityAndNotify(dispatch: RealTimeDispatch[]) {
  const overCapacity = findUnitsOverCapacity(dispatch, await getGenerators());
  if (overCapacity.length === 0) {
    return;
  }

  // node => the capacity it was alerted for
  const previousAlerts = await env.dispatch_kv.get("unitsOverCapacity");
  const alerted = previousAlerts ? (JSON.parse(previousAlerts) as Record<string, number>) : {};

  const newlyOverCapacity = overCapacity.filter((unit) => alerted[unit.node] !== unit.capacity);
  if (newlyOverCapacity.length === 0) {
    return;
  }

  for (const unit of newlyOverCapacity) {
    alerted[unit.node] = unit.capacity;
  }
  await env.dispatch_kv.put("unitsOverCapacity", JSON.stringify(alerted));

  console.log("Units over capacity: " + newlyOverCapacity.map((unit) => unit.node).join(", "));
  await sendSlackMessage(formatUnitsOverCapacityMessage(newlyOverCapacity));
}

function deepEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;

  return keysA.every((key) => deepEqual(a[key], b[key]));
}

async function sendMissingUnitsToSlack(missingUnitResponse: any) {
  let slackMessage = "";
  let sendMessage = false;
  if (missingUnitResponse.substations.notInSubstationList.length > 0) {
    slackMessage +=
      "Missing unit in substation list: `" +
      missingUnitResponse.substations.notInSubstationList.join("`, `") +
      "`" +
      "\n";
    sendMessage = true;
  }
  if (missingUnitResponse.substations.notInDispatchList.length > 0) {
    slackMessage +=
      "Missing substation in Real Time Dispatch: `" +
      missingUnitResponse.substations.notInDispatchList.join("`, `") +
      "`" +
      "\n";
    sendMessage = true;
  }
  if (missingUnitResponse.generation.notInGeneratorList.length > 0) {
    slackMessage +=
      "Missing unit in generator list: `" +
      missingUnitResponse.generation.notInGeneratorList.join("`, `") +
      "`" +
      "\n";
    sendMessage = true;
  }
  if (missingUnitResponse.generation.notInDispatchList.length > 0) {
    slackMessage +=
      "Missing generator in Real Time Dispatch: `" +
      missingUnitResponse.generation.notInDispatchList.join("`, `") +
      "`";
    sendMessage = true;
  }

  if (!sendMessage) {
    console.log("Not sending to Slack as nothing to talk about");
    return;
  }
  console.log("Sending missing units to Slack");
  await sendSlackMessage(slackMessage);
}
