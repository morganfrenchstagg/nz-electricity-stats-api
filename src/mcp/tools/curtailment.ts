import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ApiClient, round, runTool, ToolInputError } from "../api";
import { addDays, parseEnd, parseStart } from "../dates";
import {
  GENERATION_GROUPS,
  GenerationGroup,
  generationGroupOf,
  getUnit,
  matchesUnitFilter,
  UnitFilter,
  validateUnitFilter,
} from "../nodes";
import { DEFAULT_TOP, topSchema, unitFilterShape } from "../schemas";
import { todayInNz } from "../../services/nzDateTime";
import { CURTAILMENT_START } from "../../stores/curtailment";

type Causes = { price: number; release: number; other: number };

type CurtailmentResponse = {
  from: string;
  to: string;
  resolution: "daily" | "monthly";
  series: string[];
  data: [string, ...number[]][]; // MWh
  energy: Record<string, Causes>; // MWh
};

// the API's daily ranges go up to a year, so longer ones are read by month
const MAX_DAILY_DAYS = 366;
const DEFAULT_DAYS = 30;

export type CurtailmentArgs = UnitFilter & {
  from?: string;
  to?: string;
  group_by?: GenerationGroup;
  top?: number;
};

export function registerCurtailmentTool(server: McpServer, api: ApiClient) {
  server.registerTool(
    "get_curtailment",
    {
      title: "Wind and solar curtailment",
      description:
        "How much more energy wind and solar units could have generated than they were dispatched to, from 1 August 2023, by " +
        "station, operator and so on, and by day or month. Use it for questions about spilled or curtailed wind and solar, e.g. " +
        "'How much did Kaiwera Downs curtail last week?' or 'Which wind farms were curtailed most this year?'.",
      inputSchema: {
        from: z
          .string()
          .optional()
          .describe(
            "First day, month or year (YYYY-MM-DD, YYYY-MM or YYYY). Defaults to 30 days before to",
          ),
        to: z
          .string()
          .optional()
          .describe(
            "Last day, month or year. Defaults to the latest day calculated, usually a day or two ago",
          ),
        group_by: z.enum(GENERATION_GROUPS).optional().describe("Defaults to station"),
        top: topSchema,
        ...unitFilterShape,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => runTool(() => getCurtailment(api, args)),
  );
}

export async function getCurtailment(api: ApiClient, args: CurtailmentArgs) {
  validateUnitFilter(args);
  const groupBy = args.group_by ?? "station";
  const top = args.top ?? DEFAULT_TOP;

  // the API's defaults fill in what isn't given: to is the latest day calculated, and from 30 days before it
  const to = args.to ? parseEnd(args.to) : undefined;
  const from = args.from ? parseStart(args.from) : to && addDays(to, 1 - DEFAULT_DAYS);
  if (from && to && from > to) {
    throw new ToolInputError(`from (${from}) is after to (${to})`);
  }
  if (to && to < CURTAILMENT_START) {
    throw new ToolInputError(
      `There's no curtailment before ${CURTAILMENT_START}, the first day it's calculated for`,
    );
  }

  // the latest day calculated is never after today
  const daily = !from || addDays(from, MAX_DAILY_DAYS) > (to ?? todayInNz());
  const query = new URLSearchParams({
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    resolution: daily ? "daily" : "monthly",
  });
  const response = await api.get<CurtailmentResponse>(`/v1/curtailment?${query.toString()}`);
  if (!response) {
    throw new ToolInputError("There's no curtailment for that range");
  }

  const matching = response.series
    .map((node, index) => ({ node, index, unit: getUnit(node) }))
    .filter(({ unit }) => matchesUnitFilter(unit, args));

  const groups = new Map<string, Causes>();
  for (const { node, unit } of matching) {
    const name = generationGroupOf(unit, groupBy);
    const group = groups.get(name) ?? { price: 0, release: 0, other: 0 };
    const causes = response.energy[node]!;
    group.price += causes.price;
    group.release += causes.release;
    group.other += causes.other;
    groups.set(name, group);
  }

  const totalOf = (causes: Causes) => causes.price + causes.release + causes.other;
  const ordered = [...groups].sort(([, a], [, b]) => totalOf(b) - totalOf(a));
  const total = ordered.reduce((sum, [, causes]) => sum + totalOf(causes), 0);

  return {
    from: response.from,
    to: response.to,
    unit: "MWh",
    groupBy,
    curtailedMWh: round(total, 1),
    groups: {
      columns: ["group", "curtailed_MWh", "price_MWh", "release_MWh", "other_MWh"],
      rows: ordered
        .slice(0, top)
        .map(([name, causes]) => [
          name,
          round(totalOf(causes), 1),
          round(causes.price, 1),
          round(causes.release, 1),
          round(causes.other, 1),
        ]),
      ...(ordered.length > top
        ? { note: `Only the top ${top} of ${ordered.length} groups are listed` }
        : {}),
    },
    periods: {
      resolution: daily ? "daily" : "monthly",
      columns: [daily ? "day" : "month", "curtailed_MWh"],
      rows: response.data.map(([period, ...values]) => [
        daily ? period : period.slice(0, 7),
        round(
          matching.reduce((sum, { index }) => sum + values[index]!, 0),
          1,
        ),
      ]),
    },
    notes: [
      "Curtailment is how much more a wind or solar unit could have generated than it was dispatched to. What it could have " +
        "generated is its own forecast of generation potential, up to what it offered, which is also what the market " +
        "system uses while it's curtailed. It's a forecast, so a single half hour is often 10-15% out either way, but " +
        "totals over days are much closer.",
      "price: held back because the nodal price was under its offers (e.g. Kaiwera Downs offers most of its output at " +
        "a few dollars). release: being stepped back up 15 MW an interval once the price rose again. other: dispatched " +
        "under what it was generating for another reason, e.g. a constraint.",
      "Units and periods that weren't curtailed aren't listed. Days are only calculated once EMI has published both " +
        "their dispatch and offers.",
    ],
  };
}
