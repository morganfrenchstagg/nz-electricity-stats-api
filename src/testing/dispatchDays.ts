import { saveLiveInterval } from "../stores/dispatchDays";
import { rtd } from "./fixtures";

type LiveDay = {
  series: string[];
  data: (string | number)[][]; // [NZ time, ...each node's generation less load]
  pricing?: (string | number)[][]; // [NZ time, ...each node's price], 0 where it's left out
};

// stores a live day as the live dispatch sync would have, an interval at a time, which leaves its live tail as the
// day's latest intervals
export async function saveLiveDay(day: LiveDay) {
  for (const [index, [time, ...values]] of day.data.entries()) {
    const prices = day.pricing?.[index]?.slice(1) ?? [];
    await saveLiveInterval(
      day.series.map((node, column) =>
        rtd(node, +values[column]!, 0, +(prices[column] ?? 0), time as string),
      ),
    );
  }
}
