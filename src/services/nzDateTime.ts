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
