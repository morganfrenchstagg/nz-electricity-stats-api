import { env } from "cloudflare:workers";
import { createRoute, z } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { checkForMissingUnits } from "../services/missingUnits/missingUnitChecker";
import { fetchDataFromEmiApi, fetchCachedDataFromEmiApi } from "../clients/emiApi";
import aggregatesApi from "./aggregatesApi";
import { getSubstations } from "../clients/substations";
import { mapBySiteCode } from "../services/rtdMapping/mapBySiteCode";
import { getGenerators } from "../clients/generators";
import { mapByPointOfConnectionCode } from "../services/rtdMapping/mapByPointOfConnectionCode";
import { getOutageListFromCache } from "../clients/pocpApi";
import { getServiceUnavailableResponse, ONE_DAY_IN_SECONDS } from "../utilities/utilities";
import { RealTimeDispatch } from "../models/realTimeDispatch";
import { getNZDateTime, todayInNz, toIsoDate } from "../services/nzDateTime";
import { HvdcTimeseries } from "../models/hvdc";
import { EM6_HVDC_DAY_PREFIX } from "../sync/syncHvdc";
import { METERED_HVDC_DAY_PREFIX } from "../sync/syncHvdcHistory";
import { mergeHvdcDays } from "../services/hvdc/hvdc";
import { edgeCache } from "../utilities/edgeCache";
import { DispatchDay, readDispatchDay } from "../stores/dispatchDays";
import { createApi, json, message } from "../openapi";
import {
  GeneratorSchema,
  HvdcTimeseriesSchema,
  nodeList,
  nullableTimeseriesRow,
  nzTime,
  SubstationSchema,
  timeseriesRow,
  UnitSchema,
} from "./schemas";

const app = createApi();
app.use(cors());

app.route("/aggregates", aggregatesApi);

const notSyncedYet = message("The dispatch hasn't been synced yet");

const nodeNames = (description: string) => z.array(z.string()).openapi({ description });

const deltaRoute = createRoute({
  method: "get",
  path: "/delta",
  tags: ["Dispatch"],
  operationId: "getDispatchDelta",
  summary: "Nodes missing from the definitions or the dispatch",
  description:
    "Compares the latest interval with `/v1/generators` and `/v1/substations`, to find units and substations that " +
    "need adding to them, or that the dispatch no longer has.",
  responses: {
    200: json(
      "What's missing",
      z
        .object({
          lastUpdated: nzTime,
          missingUnits: z.object({
            generation: z.object({
              notInDispatchList: nodeNames("Units in service that aren't in the dispatch"),
              notInGeneratorList: nodeNames("Units in the dispatch that aren't in /v1/generators"),
            }),
            substations: z.object({
              notInDispatchList: nodeNames(
                "Substations with no points of connection in the dispatch",
              ),
              notInSubstationList: nodeNames(
                "Points of connection in the dispatch whose substation isn't in /v1/substations",
              ),
            }),
          }),
        })
        .openapi("DispatchDelta"),
    ),
    503: notSyncedYet,
  },
});

app.openapi(deltaRoute, async (c) => {
  const rtdData = await fetchCachedDataFromEmiApi();
  if (!rtdData) {
    return getServiceUnavailableResponse(c, "Live dispatch data is temporarily unavailable");
  }

  const dispatchList = rtdData.map((item) => item.PointOfConnectionCode) as string[];

  const missingUnits = await checkForMissingUnits(dispatchList);

  return c.json(
    {
      lastUpdated: rtdData[0].FiveMinuteIntervalDatetime,
      missingUnits: missingUnits,
    },
    200,
  );
});

const rtdRoute = createRoute({
  method: "get",
  path: "/rtd",
  tags: ["Dispatch"],
  operationId: "getRealTimeDispatch",
  summary: "EMI's real-time dispatch, as is",
  description:
    "A proxy to EMI's real-time dispatch API, which it caches for a minute. `/v1/dispatch/{date}` (with `since`) " +
    "and `/v1/dispatch/latest` are usually more useful.",
  responses: {
    200: json(
      "EMI's response",
      z.array(
        z
          .object({
            PointOfConnectionCode: z.string().openapi({ example: "ATI2201 ATI0" }),
            FiveMinuteIntervalDatetime: nzTime,
            SPDLoadMegawatt: z.number(),
            SPDGenerationMegawatt: z.number(),
            DollarsPerMegawattHour: z.number(),
          })
          .openapi("RealTimeDispatch"),
      ),
    ),
  },
});

app.openapi(rtdRoute, async (c) => {
  const rtd = await fetchDataFromEmiApi();
  const rtdData = await rtd.json<RealTimeDispatch[]>();
  return c.json(rtdData, 200);
});

const DEFAULT_MAX_AGE = 30;
// a past day's live dispatch only changes when EMI's file replaces it, which the hourly sync checks for
const PAST_LIVE_DAY_MAX_AGE = 300;

// until the interval after the latest one should be available (a minute after it ends), or <= 0 once it's due
function secondsUntilNextInterval(latestTimestamp: string, intervalMinutes: number): number {
  const nextDate = new Date(
    new Date(latestTimestamp).getTime() + (intervalMinutes + 1) * 1000 * 60,
  );
  return (nextDate.getTime() - getNZDateTime().getTime()) / 1000;
}

const mw = z.number().openapi({ description: "MW" });
const price = z.number().openapi({ description: "$/MWh" });

const latestRoute = createRoute({
  method: "get",
  path: "/latest",
  tags: ["Dispatch"],
  operationId: "getLatestDispatch",
  summary: "The latest interval, by station and substation",
  description:
    "The generators and substations, with each unit's dispatch and current outages, and each substation's points of " +
    "connection, in the latest 5-minute interval.",
  responses: {
    200: json(
      "The latest interval",
      z
        .object({
          lastUpdated: nzTime,
          substations: z.array(
            SubstationSchema.extend({
              pointsOfConnection: z
                .array(
                  z.object({
                    pointOfConnectionCode: z.string().openapi({ example: "ALB0331" }),
                    load: mw,
                    generation: mw,
                    price,
                  }),
                )
                .optional()
                .openapi({ description: "Absent when the dispatch has none at the substation" }),
            }),
          ),
          generators: z.array(
            GeneratorSchema.extend({
              units: z.array(
                UnitSchema.extend({
                  dispatch: z
                    .object({ load: mw, generation: mw, price })
                    .optional()
                    .openapi({ description: "Absent when the unit isn't in the dispatch" }),
                  outages: z.array(
                    z.object({
                      outageBlock: z.string(),
                      mwLost: z.number(),
                      mwRemain: z.number(),
                      from: z.string().openapi({ format: "date-time" }),
                      until: z.string().openapi({ format: "date-time" }),
                    }),
                  ),
                }),
              ),
            }),
          ),
        })
        .openapi("LatestDispatch"),
    ),
    503: notSyncedYet,
  },
});

app.openapi(latestRoute, async (c) => {
  const [rtdData, outages, substations, generators] = await Promise.all([
    fetchCachedDataFromEmiApi(),
    getOutageListFromCache(),
    getSubstations(),
    getGenerators(),
  ]);

  if (!rtdData) {
    return getServiceUnavailableResponse(c, "Live dispatch data is temporarily unavailable");
  }

  const siteCodeMap = mapBySiteCode(rtdData);
  const pointOfConnectionCodeMap = mapByPointOfConnectionCode(rtdData);

  return c.json(
    {
      lastUpdated: rtdData[0].FiveMinuteIntervalDatetime,
      substations: substations.map((substation) => ({
        ...substation,
        pointsOfConnection: siteCodeMap.get(substation.siteId),
      })),
      generators: generators.map((generator) => ({
        ...generator,
        units: generator.units.map((unit) => ({
          ...unit,
          dispatch: pointOfConnectionCodeMap.get(unit.node),
          outages:
            outages[unit.node]?.map((o) => ({
              outageBlock: o.outageBlock,
              mwLost: o.mwattLost,
              mwRemain: o.mwattRemaining,
              from: o.timeStart,
              until: o.timeEnd,
            })) || [],
        })),
      })),
    },
    200,
  );
});

// e.g. 2026-10-14 or 20261014
const DATE_FORMAT = /^\d{4}-?\d{2}-?\d{2}$/;

// /v1/dispatch/:date's since is a time of day, as the date is already in the path, e.g. 21:55:00 or 21:55
const TIME_OF_DAY_FORMAT = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

const timeOfDaySinceQuery = z.object({
  since: z
    .string()
    .regex(TIME_OF_DAY_FORMAT, "Invalid since, expected an NZ time of day like 21:55:00")
    .optional()
    .openapi({
      description:
        "Only the intervals after this NZ time of day (HH:MM:SS or HH:MM) on the date, e.g. the latest one a client " +
        "already has. `hvdc` still has all its half hours",
      example: "21:55:00",
    }),
});

// a dispatch day, from whichever source has it (see readDispatchDay), with the HVDC's half hours as hvdc. ?since= (a
// time of day) only returns the intervals after it, for clients polling today's for new ones
const dayRoute = createRoute({
  method: "get",
  path: "/{date}",
  middleware: [edgeCache] as const,
  tags: ["Dispatch"],
  operationId: "getDayDispatch",
  summary: "A day's dispatch",
  description:
    "Each node's generation less load and price in each 5-minute interval of an NZ day, from EMI's daily dispatch " +
    "files, and the HVDC's half hours. EMI publishes each day's file the day after, so until then it's the intervals " +
    "so far from EMI's real-time dispatch, with `live` true. Before 11 September 2020 (back to August 1997) it's each " +
    "unit's average metered generation and each point of connection's load in each half-hour trading period instead, " +
    "without prices. To keep today's up to date, ask for the intervals `since` the latest one you have: `series` is " +
    "the whole day's, and only ever has nodes added to the end, so the rows line up with the ones you already have.",
  request: {
    params: z.object({
      date: z
        .string()
        .regex(DATE_FORMAT, "Invalid date, expected an NZ day like 2026-10-14 or 20261014")
        .openapi({ description: "An NZ day, as YYYY-MM-DD or YYYYMMDD", example: "2026-10-14" }),
    }),
    query: timeOfDaySinceQuery,
  },
  responses: {
    200: json(
      "The day's intervals",
      z
        .object({
          series: nodeList,
          data: z.array(timeseriesRow(nzTime)).openapi({
            description:
              "A row for each interval (or trading period, before 11 September 2020): its NZ time, then each node's " +
              "generation less load (MW)",
          }),
          pricing: z.array(nullableTimeseriesRow(nzTime)).openapi({
            description:
              "A row for each interval: its NZ time, then each node's price ($/MWh), or null where there's none (the " +
              "metered data before 11 September 2020)",
          }),
          hvdc: HvdcTimeseriesSchema,
          live: z.boolean().openapi({
            description:
              "Whether it's the live dispatch's intervals so far, as EMI hasn't published the day's file yet (today, " +
              "and yesterday until it does). Those are cached until the next interval is due, rather than for a day",
          }),
        })
        .openapi("DayDispatch"),
    ),
    400: message(
      "The date isn't YYYY-MM-DD or YYYYMMDD, or since isn't an NZ time of day like 21:55:00",
    ),
    404: message("No data for this date"),
  },
});

app.openapi(dayRoute, async (c) => {
  const date = toIsoDate(c.req.valid("param").date);
  const since = c.req.valid("query").since;
  const today = todayInNz();
  if (date > today) {
    return c.json({ message: "No data for this date" }, 404);
  }

  const [day, hvdc] = await Promise.all([
    // compared with the rows' times, so it has its seconds, e.g. 21:55:00
    readDispatchDay(date, since && (since.length === 5 ? `${since}:00` : since)),
    getHvdcDay(date.replace(/-/g, "")),
  ]);
  if (!day) {
    return c.json({ message: "No data for this date" }, 404);
  }
  return c.json({ ...day.timeseries, hvdc, live: day.source === "liveDay" }, 200, {
    "Cache-Control": `max-age=${getMaxAge(day, date === today)}`,
  });
});

// a live day is cached until its next interval is due, then briefly, as today's could get it at any moment. EMI's daily
// files and the metered days only change when they're republished
function getMaxAge(day: DispatchDay, isToday: boolean): number {
  if (day.source !== "liveDay") {
    return ONE_DAY_IN_SECONDS;
  }
  const seconds = secondsUntilNextInterval(day.latestInterval!, day.intervalMinutes);
  return seconds > 0 ? seconds : isToday ? DEFAULT_MAX_AGE : PAST_LIVE_DAY_MAX_AGE;
}

// date is in the format 20261008
async function getHvdcDay(date: string): Promise<HvdcTimeseries> {
  const [metered, em6] = await Promise.all(
    [METERED_HVDC_DAY_PREFIX + date, EM6_HVDC_DAY_PREFIX + date].map(async (key) => {
      const file = await env.dispatch.get(key);
      return file ? ((await file.json()) as HvdcTimeseries) : null;
    }),
  );
  return mergeHvdcDays(metered, em6);
}

export default app;
