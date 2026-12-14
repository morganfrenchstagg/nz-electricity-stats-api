import substations from "../data/substations.json" with { type: "json" };

export async function getSubstations() {
  return substations;
}
