import { describe, expect, it } from "vitest";

import { findPeriodFile, parsePeriodFile, unzipEntry } from "./caseFile";
import { periodFile, zip } from "../../testing/caseFiles";

describe("findPeriodFile and unzipEntry", () => {
  const files = {
    "MSS_1.SPDSOLVED": "solved ".repeat(200),
    "MSS_1.PERIOD": "period ".repeat(200),
    "MSS_1.DAILY": "daily",
  };

  it("finds the .PERIOD file from the end of the zip, and unzips it from its bytes", async () => {
    const bytes = await zip(files);
    const endOffset = bytes.length - 250;

    const { offset, length, compressedSize } = findPeriodFile(bytes.subarray(endOffset), endOffset);

    // more of the zip than the entry can be read with it
    expect(await unzipEntry(bytes.slice(offset, offset + length), compressedSize)).toBe(
      files["MSS_1.PERIOD"],
    );
  });

  it("throws for a zip without one, something that isn't a zip, or too little of it", async () => {
    const without = await zip({ "MSS_1.DAILY": "daily" });
    expect(() => findPeriodFile(without, 0)).toThrow("it has no .PERIOD file");

    expect(() => findPeriodFile(new Uint8Array(100), 0)).toThrow("it isn't a zip");

    const bytes = await zip(files);
    const endOffset = bytes.length - 30;
    expect(() => findPeriodFile(bytes.subarray(endOffset), endOffset)).toThrow(
      "its directory starts before",
    );
    const { offset, compressedSize } = findPeriodFile(bytes, 0);
    await expect(unzipEntry(bytes.slice(offset, offset + 60), compressedSize)).rejects.toThrow(
      "longer than",
    );
  });
});

describe("parsePeriodFile", () => {
  it("has each intermittent unit's potential, by the interval's NZ time", () => {
    const text = periodFile("20-DEC-2026 08:45", {
      "LTN2201 TUR0": 178.8,
      "WWD1102 WWD0": 0,
      "BEN2202 BEN0": null,
    });

    expect(parsePeriodFile(text)).toEqual({
      "2026-12-20T08:45:00": { "LTN2201 TUR0": 178.8, "WWD1102 WWD0": 0 },
    });
  });

  it("throws for an interval that isn't as expected", () => {
    expect(() => parsePeriodFile(periodFile("2026-12-20 08:45", { "LTN2201 TUR0": 1 }))).toThrow(
      `"2026-12-20 08:45" isn't an interval`,
    );
  });
});
