export type Timeseries = {
  series: string[];
  data: any[];
  pricing: any[];
};

// the live dispatch's latest intervals on an NZ date (e.g. 2026-10-14), with all of that day's nodes
export type LiveTail = Timeseries & { date: string };
