import { checkForMissingUnits } from "./missingUnitChecker";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { getGenerators, UnitDefinition } from "../../clients/generators";
import { getSubstations } from "../../clients/substations";

vi.mock("../../clients/generators");
vi.mock("../../clients/substations");

const mockedGetGenerators = vi.mocked(getGenerators);
const mockedGetSubstations = vi.mocked(getSubstations);

// a site with one unit, at node 1234567890 ABCD unless the unit says otherwise
function generator(unit: Partial<UnitDefinition> = {}) {
  return {
    units: [
      {
        node: "1234567890 ABCD",
        name: "",
        unitCode: "",
        capacity: 0,
        fuel: "",
        fuelCode: "",
        commissioned: "1899-12-31T12:30:00.000Z",
        ...unit,
      },
    ],
    site: "",
    name: "",
    location: { lat: 0, long: 0 },
    gridZone: "",
    island: "",
    operator: "",
  };
}

function substation(siteId: string) {
  return {
    siteId,
    lat: 0,
    long: 0,
    description: "",
    type: "ACSTN",
    gridZone: 0,
    island: "north",
  };
}

const noneMissing = {
  generation: { notInDispatchList: [], notInGeneratorList: [] },
  substations: { notInDispatchList: [], notInSubstationList: [] },
};

describe("checkForMissingUnits", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockedGetGenerators.mockResolvedValue([]);
    mockedGetSubstations.mockResolvedValue([]);
  });

  it("should return an empty array if there are no generators", async () => {
    expect(await checkForMissingUnits([])).toEqual(noneMissing);
  });

  it("should return an empty array if there are no missing units", async () => {
    mockedGetGenerators.mockResolvedValue([generator()]);

    expect(await checkForMissingUnits(["1234567890 ABCD"])).toEqual(noneMissing);
  });

  it("should return an array of missing units if there are missing units in the dispatch list", async () => {
    mockedGetGenerators.mockResolvedValue([generator()]);

    expect(await checkForMissingUnits([])).toEqual({
      ...noneMissing,
      generation: { notInDispatchList: ["1234567890 ABCD"], notInGeneratorList: [] },
    });
  });

  describe("units in and out of service", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-14T09:00:00Z"));
    });

    async function notInDispatchList(unit: Partial<UnitDefinition>) {
      mockedGetGenerators.mockResolvedValue([generator(unit)]);
      return (await checkForMissingUnits([])).generation.notInDispatchList;
    }

    it("should not report a unit missing from the dispatch list once it has been decommissioned", async () => {
      expect(await notInDispatchList({ decomissioned: "2026-10-14T08:59:59.000Z" })).toEqual([]);
    });

    it("should still report a unit missing from the dispatch list before its decommissioning date", async () => {
      expect(await notInDispatchList({ decomissioned: "2026-10-14T09:00:01.000Z" })).toEqual([
        "1234567890 ABCD",
      ]);
    });

    it("should not report a unit missing from the dispatch list while it's still being commissioned", async () => {
      expect(await notInDispatchList({ commissioned: undefined })).toEqual([]);
    });

    it("should not report a unit missing from the dispatch list before its commissioning date", async () => {
      expect(await notInDispatchList({ commissioned: "2026-10-14T09:00:01.000Z" })).toEqual([]);
    });

    it("should report a unit missing from the dispatch list from its commissioning date", async () => {
      expect(await notInDispatchList({ commissioned: "2026-10-14T09:00:00.000Z" })).toEqual([
        "1234567890 ABCD",
      ]);
    });
  });

  it("should return an array of units not in the generator list if there are units not in the generator list", async () => {
    expect(await checkForMissingUnits(["1234567890 ABCD"])).toEqual({
      ...noneMissing,
      generation: { notInDispatchList: [], notInGeneratorList: ["1234567890 ABCD"] },
    });
  });

  it("should satisfy both conditions if there are missing units and units not in the generator list", async () => {
    mockedGetGenerators.mockResolvedValue([generator()]);

    expect(await checkForMissingUnits(["9876543210 ABCD"])).toEqual({
      ...noneMissing,
      generation: {
        notInDispatchList: ["1234567890 ABCD"],
        notInGeneratorList: ["9876543210 ABCD"],
      },
    });
  });

  it("should not include substation units in the generator list", async () => {
    mockedGetGenerators.mockResolvedValue([generator()]);

    expect(await checkForMissingUnits(["1234567890", "1234567890 ABCD"])).toEqual({
      ...noneMissing,
      substations: { notInDispatchList: [], notInSubstationList: ["1234567890"] },
    });
  });

  it("should show missing substation units if there are missing substation units in the dispatch list", async () => {
    mockedGetSubstations.mockResolvedValue([substation("ABC")]);

    expect(await checkForMissingUnits([])).toEqual({
      ...noneMissing,
      substations: { notInDispatchList: ["ABC"], notInSubstationList: [] },
    });
  });

  it("should show nothing if all substations are in the dispatch list", async () => {
    mockedGetSubstations.mockResolvedValue([substation("ABC")]);

    expect(await checkForMissingUnits(["ABC1234", "ABC1235"])).toEqual(noneMissing);
  });

  it("should show missing substation units if there are missing substation units in the substation list", async () => {
    expect(await checkForMissingUnits(["ABC1234"])).toEqual({
      ...noneMissing,
      substations: { notInDispatchList: [], notInSubstationList: ["ABC1234"] },
    });
  });

  it("should satisfy all conditions", async () => {
    mockedGetGenerators.mockResolvedValue([generator()]);
    mockedGetSubstations.mockResolvedValue([substation("ABCD")]);

    expect(await checkForMissingUnits(["9876543210 ABCD", "DEF1234"])).toEqual({
      generation: {
        notInDispatchList: ["1234567890 ABCD"],
        notInGeneratorList: ["9876543210 ABCD"],
      },
      substations: { notInDispatchList: ["ABCD"], notInSubstationList: ["DEF1234"] },
    });
  });
});
