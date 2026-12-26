/**
 * An RTD case file's .PERIOD file, as EMI has it but with only the columns that are read, plus one that isn't. Units are
 * their potential (MW), or null for one that isn't intermittent.
 */
export function periodFile(interval: string, units: Record<string, number | null>): string {
  return [
    "C,MSS,EXPORTER,PERIOD,ALL,2026/12/19,19:19:39",
    "I,MSSDATA,TRADERPERIODS,1.0,PNODENAME,TRADERID,INTERVAL,TRADETYPE,IGPOTENTIALMW,FOGP",
    ...Object.entries(units).flatMap(([unit, potential]) => [
      `D,MSSDATA,TRADERPERIODS,1.0,${unit},38486,${interval},ENOF,${potential ?? 9999},${potential ?? 9999}`,
      `D,MSSDATA,TRADERPERIODS,1.0,${unit},38486,${interval},PLRO,1,1`,
    ]),
    "I,MSSDATA,BIDSANDOFFERS,1.0,PNODENAME,TRADERID,INTERVAL,TRADETYPE,TRANCHE",
    `D,MSSDATA,BIDSANDOFFERS,1.0,LTN2201 TUR0,38486,${interval},ENOF,1`,
    "C,END OF REPORT,7",
  ].join("\r\n");
}

// a zip of the files, deflated. like EMI's, their sizes are only in its directory (which bit 3 of their flags says) and
// after their contents. their own headers have an extra field the directory doesn't
export async function zip(files: Record<string, string>): Promise<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder();
  const entries: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;

  for (const [name, text] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const contents = new Uint8Array(
      await new Response(
        new Blob([text]).stream().pipeThrough(new CompressionStream("deflate-raw")),
      ).arrayBuffer(),
    );
    const extra = new Uint8Array(28);
    const local = record(30, [
      [0, 0x04034b50, 4],
      [6, 8, 2],
      [8, 8, 2],
      [26, nameBytes.length, 2],
      [28, extra.length, 2],
    ]);
    const entry = record(46, [
      [0, 0x02014b50, 4],
      [10, 8, 2],
      [20, contents.length, 4],
      [28, nameBytes.length, 2],
      [42, offset, 4],
    ]);
    const sizes = record(16, [
      [0, 0x08074b50, 4],
      [8, contents.length, 4],
    ]);
    entries.push(local, nameBytes, extra, contents, sizes);
    directory.push(entry, nameBytes);
    offset += local.length + nameBytes.length + extra.length + contents.length + sizes.length;
  }

  const end = record(22, [
    [0, 0x06054b50, 4],
    [16, offset, 4],
  ]);
  return new Uint8Array(
    await new Blob([...entries, ...directory, end] as Uint8Array<ArrayBuffer>[]).arrayBuffer(),
  );
}

function record(length: number, fields: [offset: number, value: number, bytes: 2 | 4][]) {
  const view = new DataView(new ArrayBuffer(length));
  for (const [offset, value, bytes] of fields) {
    if (bytes === 2) {
      view.setUint16(offset, value, true);
    } else {
      view.setUint32(offset, value, true);
    }
  }
  return new Uint8Array(view.buffer);
}
