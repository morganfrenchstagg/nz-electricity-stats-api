import { checkForMissingUnits } from "./missingUnitChecker";

type MissingUnits = Awaited<ReturnType<typeof checkForMissingUnits>>;

// how long something has to stop being missing before it's alerted again when it next goes missing. some substations
// drop in and out of the dispatch from one interval to the next (e.g. when they have no load), and the ones that are
// always missing would otherwise be alerted again each time
const FORGET_AFTER_MS = 24 * 60 * 60 * 1000;

const KINDS = [
  {
    id: "notInSubstationList",
    label: "Missing unit in substation list",
    units: (missing: MissingUnits) => missing.substations.notInSubstationList,
  },
  {
    id: "substationNotInDispatch",
    label: "Missing substation in Real Time Dispatch",
    units: (missing: MissingUnits) => missing.substations.notInDispatchList,
  },
  {
    id: "notInGeneratorList",
    label: "Missing unit in generator list",
    units: (missing: MissingUnits) => missing.generation.notInGeneratorList,
  },
  {
    id: "generatorNotInDispatch",
    label: "Missing generator in Real Time Dispatch",
    units: (missing: MissingUnits) => missing.generation.notInDispatchList,
  },
];

// "<kind>:<unit>" => when it was last seen missing (ms since epoch)
export type MissingUnitAlerts = Record<string, number>;

export type NewlyMissing = { label: string; units: string[] }[];

/**
 * Works out which units have gone missing since they were last alerted, and records everything missing now as seen
 * missing. An alert is forgotten once its unit hasn't been missing for a day, so it's alerted again if it goes
 * missing again after that.
 */
export function findNewlyMissingUnits(
  missing: MissingUnits,
  alerts: MissingUnitAlerts,
  now: number,
): { newlyMissing: NewlyMissing; alerts: MissingUnitAlerts } {
  const nextAlerts = Object.fromEntries(
    Object.entries(alerts).filter(([, lastSeenMissing]) => now - lastSeenMissing < FORGET_AFTER_MS),
  );

  const newlyMissing = KINDS.map((kind) => {
    const units = kind.units(missing);
    const newUnits = units.filter((unit) => !(`${kind.id}:${unit}` in nextAlerts));
    for (const unit of units) {
      nextAlerts[`${kind.id}:${unit}`] = now;
    }
    return { label: kind.label, units: newUnits };
  }).filter((kind) => kind.units.length > 0);

  return { newlyMissing, alerts: nextAlerts };
}

export function formatNewlyMissingMessage(newlyMissing: NewlyMissing): string {
  return newlyMissing.map((kind) => `${kind.label}: \`${kind.units.join("`, `")}\``).join("\n");
}
