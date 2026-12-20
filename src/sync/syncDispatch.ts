import { z } from "zod";
import { env } from "cloudflare:workers";
import { checkForMissingUnits } from "../services/missingUnits/missingUnitChecker";
import { fetchDataFromEmiApi } from "../clients/emiApi";
import { saveLiveInterval } from "../stores/dispatchDays";
import { getOutageListFromPocp } from "../clients/pocpApi";
import { mapOutagesByUnit } from "../services/outageMapping/outageMapper";
import { getGenerators } from "../clients/generators";
import { PocpOutage } from "../models/pocpOutage";
import { sendSlackMessage } from "../clients/slack";
import { checkForNewGenerationRecords } from "./syncGenerationRecords";
import {
  findUnitsOverCapacity,
  formatUnitsOverCapacityMessage,
} from "../services/overCapacity/overCapacityChecker";
import {
  RealTimeDispatch,
  RealTimeDispatchResponse,
  realTimeDispatchResponseSchema,
} from "../models/realTimeDispatch";
import { CheckpointMetadata } from "../models/checkpointMetadata";
import {
  findNewlyMissingUnits,
  formatNewlyMissingMessage,
  MissingUnitAlerts,
} from "../services/missingUnits/missingUnitAlerts";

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

  const data = await fetchLatestDispatch();
  if (data) {
    const lastUpdatedRtd = data[0].FiveMinuteIntervalDatetime;

    console.log("Latest dispatch time from EMI RTD API: " + lastUpdatedRtd);

    if (`"${lastUpdatedRtd}"` === lastUpdated) {
      console.log("Data is up to date, skipping writing to R2");
      return;
    }

    await saveLiveInterval(data);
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

// null when EMI fails, sends no dispatch (it sometimes returns []) or sends something unusable. each is skipped, so the
// outages still refresh, and the stale data check alerts if it keeps happening
async function fetchLatestDispatch(): Promise<RealTimeDispatchResponse | null> {
  const response = await fetchDataFromEmiApi();
  if (response.status !== 200) {
    return null;
  }
  const json: unknown = await response.json();
  if (Array.isArray(json) && json.length === 0) {
    console.log("EMI RTD API returned no dispatch, skipping");
    return null;
  }
  const parsed = realTimeDispatchResponseSchema.safeParse(json);
  if (!parsed.success) {
    console.error(
      "EMI RTD API returned dispatch in an unexpected shape",
      z.prettifyError(parsed.error),
    );
    return null;
  }
  return parsed.data;
}

function getNZDateTime(): Date {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Pacific/Auckland" }));
}

// the KV key of the units alerted as missing (see MissingUnitAlerts)
const MISSING_UNIT_ALERTS_KEY = "missingUnitAlerts";

// each missing unit is only alerted once, until it's stopped being missing for a while (see findNewlyMissingUnits).
// the first sync only records what's missing, so it doesn't alert everything that's been missing all along
async function checkForMissingUnitsAndNotify(lastDispatch: RealTimeDispatch[]) {
  const missing = await checkForMissingUnits(
    lastDispatch.map((item) => item.PointOfConnectionCode),
  );

  const previousAlerts = await env.dispatch_kv.get(MISSING_UNIT_ALERTS_KEY);
  const { newlyMissing, alerts } = findNewlyMissingUnits(
    missing,
    previousAlerts ? (JSON.parse(previousAlerts) as MissingUnitAlerts) : {},
    Date.now(),
  );
  await env.dispatch_kv.put(MISSING_UNIT_ALERTS_KEY, JSON.stringify(alerts));

  if (!previousAlerts || newlyMissing.length === 0) {
    return;
  }
  console.log("Sending newly missing units to Slack");
  await sendSlackMessage(formatNewlyMissingMessage(newlyMissing));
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
