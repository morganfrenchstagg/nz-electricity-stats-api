import { createRoute, z } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { createApi, json, message } from "../openapi";
import { nzDate, nzTime, timeseriesRow } from "./schemas";
import { edgeCache } from "../utilities/edgeCache";
import {
  getServiceUnavailableResponse,
  ONE_DAY_IN_SECONDS,
  ONE_HOUR_IN_SECONDS,
} from "../utilities/utilities";
import { addDays, monthsBetween, toIsoDate } from "../services/nzDateTime";
import { atDispatchedTimes, CurtailmentCause } from "../services/curtailment/curtailment";
import {
  CURTAILMENT_START,
  CurtailmentMonth,
  getLatestCurtailmentDay,
  readCurtailmentDay,
  readCurtailmentMonth,
} from "../stores/curtailment";

const app = createApi();
app.use(cors());

const DATE_FORMAT = /^\d{4}-?\d{2}-?\d{2}$/;
const INVALID_DATE = "Invalid date, expected an NZ day like 2026-12-18 or 20261218";

// a daily range reads each month's file, so it's kept to a year
const MAX_DAILY_DAYS = 366;
const DEFAULT_DAILY_DAYS = 30;

// a real date, not just one in the format (e.g. 2026-02-30, which Date.parse takes to be 2 March)
function isValidDate(date: string): boolean {
  if (!DATE_FORMAT.test(date)) {
    return false;
  }
  const iso = toIsoDate(date);
  const time = Date.parse(iso);
  return !isNaN(time) && new Date(time).toISOString().slice(0, 10) === iso;
}

const unitList = z.array(z.string()).openapi({
  description:
    "The units, in the order of each row's values, by point of connection and unit code (e.g. `KIW2201 KWE0`)",
  example: ["GOR0331 KWD0", "KIW2201 KWE0"],
});

const EnergyByCauseSchema = z
  .record(
    z.string(),
    z.object({
      price: z.number().openapi({
        description:
          "Held at the offers it priced under the nodal price, or partly dispatched in the tranche setting it",
      }),
      release: z.number().openapi({
        description:
          "Being stepped back up to what it can generate (15MW an interval) once the price is over its offers again",
      }),
      other: z.number().openapi({
        description:
          "Dispatched under what it was generating without its offers being why, e.g. a constraint",
      }),
    }),
  )
  .openapi("CurtailmentEnergy", {
    description: "Each unit's curtailment (MWh) by why it was curtailed",
    example: { "KIW2201 KWE0": { price: 1210.5, release: 31.2, other: 0 } },
  });

const CURTAILMENT_DESCRIPTION =
  "How much more wind and solar units could have generated than they were dispatched to. What a unit could have " +
  "generated is its own forecast of generation potential (FOGP) for the trading period, up to what it offered, which " +
  "is what the market system takes it to be while it's curtailed. It's a forecast, so over a single half hour it's " +
  "often 10-15% out either way, but it isn't biased, so it's much closer over a day or more. From 1 August 2023.";

const dayRoute = createRoute({
  method: "get",
  path: "/{date}",
  middleware: [edgeCache] as const,
  tags: ["Curtailment"],
  operationId: "getDayCurtailment",
  summary: "A day's curtailment",
  description:
    `${CURTAILMENT_DESCRIPTION} Each intermittent unit's curtailment in each 5-minute interval of an NZ day, and over ` +
    "the day by cause. It's calculated once EMI has published both the day's dispatch and offers, a day or two after.",
  request: {
    params: z.object({
      date: z
        .string()
        .refine((date) => date === "latest" || isValidDate(date), INVALID_DATE)
        .openapi({
          description:
            "An NZ day, as YYYY-MM-DD or YYYYMMDD, or `latest` for the latest one calculated",
          example: "2026-12-18",
        }),
    }),
  },
  responses: {
    200: json(
      "The day's curtailment",
      z
        .object({
          date: nzDate,
          series: unitList.openapi({
            description:
              "The units with a forecast of generation potential that day (wind and some solar), in the order of " +
              "each row's values",
          }),
          data: z.array(timeseriesRow(nzTime)).openapi({
            description:
              "A row for each interval, at the NZ time of the next one, as that's when its units were dispatched " +
              "to be at what they were, then each unit's curtailment (MW). It's beside each unit's MW at the same " +
              "time in `/v1/dispatch`, its MW at the start of that interval. The next interval is the next one the " +
              "day has, as EMI leaves out a few a day. Midnight's is the last interval of the day before. On the " +
              "day daylight saving ends, the repeated hour is its second time through",
            example: [["2026-12-18T00:00:00", 5.7, 22.8]],
          }),
          energy: EnergyByCauseSchema,
        })
        .openapi("DayCurtailment"),
    ),
    400: message("The date isn't YYYY-MM-DD, YYYYMMDD or latest"),
    404: message("No curtailment for this date"),
    503: message("Curtailment has not been calculated yet"),
  },
});

app.openapi(dayRoute, async (c) => {
  let date = c.req.valid("param").date;
  if (date === "latest") {
    const latest = await getLatestCurtailmentDay();
    if (!latest) {
      return getServiceUnavailableResponse(c, "Curtailment has not been calculated yet");
    }
    date = latest;
  }

  const [day, dayBefore] = await Promise.all([
    readCurtailmentDay(toIsoDate(date)),
    readCurtailmentDay(addDays(toIsoDate(date), -1)),
  ]);
  if (!day) {
    return c.json({ message: "No curtailment for this date" }, 404);
  }

  // a day is calculated again if EMI republishes its dispatch, which it usually does within a few days
  const maxAgeSeconds = c.req.param("date") === "latest" ? ONE_HOUR_IN_SECONDS : ONE_DAY_IN_SECONDS;
  return c.json(atDispatchedTimes(day, dayBefore), 200, {
    "Cache-Control": `max-age=${maxAgeSeconds}`,
  });
});

const rangeRoute = createRoute({
  method: "get",
  path: "/",
  middleware: [edgeCache] as const,
  tags: ["Curtailment"],
  operationId: "getCurtailment",
  summary: "Curtailment by day or month",
  description:
    `${CURTAILMENT_DESCRIPTION} Each unit's curtailment (MWh) in each day or month of a range, and over the range by ` +
    "cause. Only the units curtailed in the range are listed.",
  request: {
    query: z.object({
      from: z
        .string()
        .refine(isValidDate, INVALID_DATE)
        .optional()
        .openapi({
          description:
            "The first NZ day, as YYYY-MM-DD or YYYYMMDD. Defaults to 30 days before `to` for daily, or the first day " +
            "of curtailment (1 August 2023) for monthly",
          example: "2026-12-01",
        }),
      to: z.string().refine(isValidDate, INVALID_DATE).optional().openapi({
        description: "The last NZ day, up to the latest one calculated (the default)",
        example: "2026-12-18",
      }),
      resolution: z
        .enum(["daily", "monthly"])
        .optional()
        .openapi({
          description: `Defaults to daily. A daily range can be up to ${MAX_DAILY_DAYS} days`,
        }),
    }),
  },
  responses: {
    200: json(
      "The curtailment in each day or month",
      z
        .object({
          from: nzDate,
          to: nzDate,
          resolution: z.enum(["daily", "monthly"]),
          series: unitList,
          data: z.array(timeseriesRow(nzDate)).openapi({
            description:
              "A row for each day (or month) calculated: its first day, then each unit's curtailment (MWh)",
            example: [["2026-12-18", 120.4, 512.9]],
          }),
          energy: EnergyByCauseSchema,
        })
        .openapi("CurtailmentRange"),
    ),
    400: message("from or to isn't a date, from is after to, or a daily range is over a year"),
    503: message("Curtailment has not been calculated yet"),
  },
});

app.openapi(rangeRoute, async (c) => {
  const query = c.req.valid("query");
  const resolution = query.resolution ?? "daily";

  const latest = await getLatestCurtailmentDay();
  if (!latest) {
    return getServiceUnavailableResponse(c, "Curtailment has not been calculated yet");
  }

  // never past the latest day calculated, so the range says what it covers
  const to = query.to && toIsoDate(query.to) < latest ? toIsoDate(query.to) : latest;
  const from = query.from
    ? toIsoDate(query.from)
    : resolution === "daily"
      ? addDays(to, 1 - DEFAULT_DAILY_DAYS)
      : CURTAILMENT_START;
  if (from > latest) {
    return c.json(
      { message: `There's no curtailment after ${latest}, the latest day calculated` },
      400,
    );
  }
  if (from > to) {
    return c.json({ message: "from is after to" }, 400);
  }
  if (resolution === "daily" && addDays(from, MAX_DAILY_DAYS) <= to) {
    return c.json({ message: `A daily range can be up to ${MAX_DAILY_DAYS} days` }, 400);
  }

  const months = await Promise.all(
    monthsBetween(from < CURTAILMENT_START ? CURTAILMENT_START : from, to).map(
      readCurtailmentMonth,
    ),
  );
  const days = months
    .flatMap((month) => Object.entries(month ?? ({} as CurtailmentMonth)))
    .filter(([date]) => from <= date && date <= to);

  const series = [...new Set(days.flatMap(([, units]) => Object.keys(units)))].sort();
  const energy = Object.fromEntries(
    series.map((unit) => [unit, { price: 0, release: 0, other: 0 }]),
  );
  const rows = new Map<string, number[]>();
  for (const [date, units] of days) {
    const period = resolution === "daily" ? date : date.slice(0, 7) + "-01";
    const row = rows.get(period) ?? series.map(() => 0);
    series.forEach((unit, index) => {
      const causes = units[unit];
      if (!causes) {
        return;
      }
      for (const cause of Object.keys(causes) as CurtailmentCause[]) {
        row[index]! += causes[cause];
        energy[unit]![cause] += causes[cause];
      }
    });
    rows.set(period, row);
  }

  const response = {
    from,
    to,
    resolution,
    series,
    data: [...rows].map(([period, row]) => [period, ...row.map(round)] as [string, ...number[]]),
    energy: Object.fromEntries(
      Object.entries(energy).map(([unit, causes]) => [
        unit,
        { price: round(causes.price), release: round(causes.release), other: round(causes.other) },
      ]),
    ),
  };

  return c.json(response, 200, { "Cache-Control": `max-age=${ONE_HOUR_IN_SECONDS}` });
});

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export default app;
