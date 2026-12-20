export function getNZDateTime(): Date {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Pacific/Auckland" }));
}

// today's date in NZ, e.g. 2026-10-14
export function todayInNz(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland" }).format(now);
}

// e.g. 20261014 => 2026-10-14. a date that already has its dashes is returned as it is
export function toIsoDate(date: string): string {
  const digits = date.replace(/-/g, "");
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

// e.g. (2026-10-14, 1) => 2026-10-15, or (2026-10-14, -1) => 2026-10-13
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(date) + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// each month from from's to to's, e.g. (2025-11-14, 2026-01-02) => 2025-11, 2025-12, 2026-01
export function monthsBetween(from: string, to: string): string[] {
  const months = [] as string[];
  for (let month = from.slice(0, 7); month <= to.slice(0, 7);) {
    months.push(month);
    const [year, monthNumber] = month.split("-").map(Number) as [number, number];
    month =
      monthNumber === 12 ? `${year + 1}-01` : `${year}-${String(monthNumber + 1).padStart(2, "0")}`;
  }
  return months;
}
