import { z } from "zod";

const realTimeDispatchSchema = z.object({
  PointOfConnectionCode: z.string(),
  FiveMinuteIntervalDatetime: z.string(),
  SPDLoadMegawatt: z.number(),
  SPDGenerationMegawatt: z.number(),
  DollarsPerMegawattHour: z.number(),
});

// at least one node, as the sync reads the interval from the first. EMI sometimes returns [], which the sync checks
// for before parsing, so it isn't logged as malformed
export const realTimeDispatchResponseSchema = z.tuple(
  [realTimeDispatchSchema],
  realTimeDispatchSchema,
);

export type RealTimeDispatch = z.infer<typeof realTimeDispatchSchema>;
export type RealTimeDispatchResponse = z.infer<typeof realTimeDispatchResponseSchema>;
