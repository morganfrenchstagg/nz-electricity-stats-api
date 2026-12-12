import mbieQuarterlyGeneration from "../../data/mbieQuarterlyGeneration.json" with { type: "json" };
import { DispatchAggregate, DispatchAggregateTimeseries } from "../../models/dispatchAggregate";
import { getUnit, isUnitNode } from "../../mcp/nodes";
import { sumQuarters } from "../dispatchAggregation/dispatchAggregation";

// the first quarter EMI's metered data has all of, as it begins in August 1997. the quarters before it come from MBIE's
// quarterly electricity table (see the README's "Generation before August 1997")
export const FIRST_AGGREGATED_QUARTER = "1997-10-01";

// fuels the metered data has none of at first, and the first quarter it has each in. before then, each is MBIE's in the
// quarters after FIRST_AGGREGATED_QUARTER too. the metered data has no wind until July 2004, as the wind farms before
// then were embedded in local networks, and MBIE's solar is distributed (rooftop) solar, which the map has the solar
// API's estimate of from July 2015, when Himawari-8's readings begin
export const MBIE_FUELS_UNTIL: Record<string, string> = {
  Wind: "2004-07-01",
  Solar: "2015-07-01",
};

// generators.json's fuels, in the order they're listed, renewables first. Other is MBIE's fuels that aren't in the
// dispatch data. anything else (e.g. Unknown, for a unit generators.json doesn't have yet) goes last
export const FUEL_ORDER = [
  "Hydro",
  "Geothermal",
  "Wind",
  "Solar",
  "Gas",
  "Coal/Gas",
  "Diesel",
  "Battery",
  "Other",
];

// MBIE's fuels that generators.json names differently. MBIE has Huntly's Rankine units' generation as Coal or Gas by
// what they burnt, so before 1997 Coal/Gas is all the coal-fired generation, and Huntly's gas is in Gas. Oil is the
// oil-fired plant, the nearest generators.json has to which is Diesel. biogas, wood and waste heat are cogeneration and
// embedded plant the dispatch data doesn't have
const MBIE_FUELS: Record<string, string> = {
  Coal: "Coal/Gas",
  Oil: "Diesel",
  Biogas: "Other",
  Wood: "Other",
  "Waste Heat": "Other",
};

/**
 * National generation by fuel (MWh) in each calendar quarter. The quarters before FIRST_AGGREGATED_QUARTER are MBIE's,
 * with its fuels named as generators.json's are, and the rest are each year's monthly aggregate summed by fuel, with
 * MBIE's for the fuels in MBIE_FUELS_UNTIL until then. As in the MCP tools, a unit only counts in quarters where its net
 * energy is above 0, so batteries charging and dispatchable loads aren't generation.
 */
export function getQuarterlyGeneration(monthly: DispatchAggregate[]): DispatchAggregateTimeseries {
  const mbieQuarters = new Map(
    mbieQuarterlyGeneration.data.map(([from, ...values]) => {
      const fuels = new Map<string, number>();
      mbieQuarterlyGeneration.series.forEach((mbieFuel, index) => {
        const fuel = MBIE_FUELS[mbieFuel] ?? mbieFuel;
        fuels.set(fuel, (fuels.get(fuel) ?? 0) + (values[index] as number));
      });
      return [from as string, fuels];
    }),
  );
  const quarters = [...mbieQuarters]
    .filter(([from]) => from < FIRST_AGGREGATED_QUARTER)
    .map(([from, fuels]) => ({ from, fuels }));

  for (const year of monthly) {
    for (const quarter of sumQuarters(year).data) {
      if (quarter.from < FIRST_AGGREGATED_QUARTER) {
        continue;
      }
      const fuels = new Map<string, number>();
      for (const node in quarter.nodes) {
        const net = quarter.nodes[node].g - quarter.nodes[node].l;
        if (isUnitNode(node) && net > 0) {
          const { fuel } = getUnit(node);
          fuels.set(fuel, (fuels.get(fuel) ?? 0) + net);
        }
      }
      for (const [fuel, until] of Object.entries(MBIE_FUELS_UNTIL)) {
        if (quarter.from < until) {
          fuels.set(fuel, mbieQuarters.get(quarter.from)!.get(fuel)!);
        }
      }
      quarters.push({ from: quarter.from, fuels });
    }
  }
  quarters.sort((a, b) => a.from.localeCompare(b.from));

  const series = [...new Set(quarters.flatMap((quarter) => [...quarter.fuels.keys()]))].sort(
    (a, b) => fuelRank(a) - fuelRank(b) || a.localeCompare(b),
  );
  const data = quarters.map((quarter): [string, ...number[]] => [
    quarter.from,
    ...series.map((fuel) => Math.round((quarter.fuels.get(fuel) ?? 0) * 1000) / 1000),
  ]);

  return { series, data };
}

function fuelRank(fuel: string): number {
  const rank = FUEL_ORDER.indexOf(fuel);
  return rank === -1 ? FUEL_ORDER.length : rank;
}
