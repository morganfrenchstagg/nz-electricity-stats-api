import { describe, expect, it } from "vitest";
import { findNewlyMissingUnits, formatNewlyMissingMessage } from "./missingUnitAlerts";

const HOUR = 60 * 60 * 1000;
const now = Date.parse("2026-12-16T08:00:00Z");

function missing({
  substationsNotInDispatch = [] as string[],
  generatorsNotInDispatch = [] as string[],
} = {}) {
  return {
    generation: { notInDispatchList: generatorsNotInDispatch, notInGeneratorList: [] },
    substations: { notInDispatchList: substationsNotInDispatch, notInSubstationList: [] },
  };
}

describe("findNewlyMissingUnits", () => {
  it("returns units that haven't been alerted, and records them as seen missing", () => {
    expect(
      findNewlyMissingUnits(missing({ substationsNotInDispatch: ["GFD", "MLG"] }), {}, now),
    ).toEqual({
      newlyMissing: [{ label: "Missing substation in Real Time Dispatch", units: ["GFD", "MLG"] }],
      alerts: { "substationNotInDispatch:GFD": now, "substationNotInDispatch:MLG": now },
    });
  });

  it("only returns the units that weren't already alerted", () => {
    const { newlyMissing } = findNewlyMissingUnits(
      missing({ substationsNotInDispatch: ["GFD", "TKR"] }),
      { "substationNotInDispatch:GFD": now - 2 * HOUR },
      now,
    );

    expect(newlyMissing).toEqual([
      { label: "Missing substation in Real Time Dispatch", units: ["TKR"] },
    ]);
  });

  it("doesn't alert again for a unit that came back and went missing again within a day", () => {
    const { newlyMissing, alerts } = findNewlyMissingUnits(
      missing({ substationsNotInDispatch: ["TKR"] }),
      { "substationNotInDispatch:TKR": now - 23 * HOUR },
      now,
    );

    expect(newlyMissing).toEqual([]);
    expect(alerts).toEqual({ "substationNotInDispatch:TKR": now });
  });

  it("keeps a unit that's no longer missing for a day, then forgets it", () => {
    expect(
      findNewlyMissingUnits(missing(), { "substationNotInDispatch:TKR": now - 23 * HOUR }, now)
        .alerts,
    ).toEqual({ "substationNotInDispatch:TKR": now - 23 * HOUR });
    expect(
      findNewlyMissingUnits(missing(), { "substationNotInDispatch:TKR": now - 24 * HOUR }, now)
        .alerts,
    ).toEqual({});
  });

  it("alerts again for a unit that goes missing a day after it was last missing", () => {
    const { newlyMissing } = findNewlyMissingUnits(
      missing({ substationsNotInDispatch: ["TKR"] }),
      { "substationNotInDispatch:TKR": now - 25 * HOUR },
      now,
    );

    expect(newlyMissing).toEqual([
      { label: "Missing substation in Real Time Dispatch", units: ["TKR"] },
    ]);
  });

  it("tracks the same code separately in each list", () => {
    const { newlyMissing } = findNewlyMissingUnits(
      missing({ substationsNotInDispatch: ["WWD"], generatorsNotInDispatch: ["WWD"] }),
      { "substationNotInDispatch:WWD": now },
      now,
    );

    expect(newlyMissing).toEqual([
      { label: "Missing generator in Real Time Dispatch", units: ["WWD"] },
    ]);
  });
});

describe("formatNewlyMissingMessage", () => {
  it("lists each kind of missing unit on its own line", () => {
    expect(
      formatNewlyMissingMessage([
        { label: "Missing substation in Real Time Dispatch", units: ["CPK", "KWA"] },
        { label: "Missing generator in Real Time Dispatch", units: ["WWD1102 WWD0"] },
      ]),
    ).toBe(
      "Missing substation in Real Time Dispatch: `CPK`, `KWA`\n" +
        "Missing generator in Real Time Dispatch: `WWD1102 WWD0`",
    );
  });
});
