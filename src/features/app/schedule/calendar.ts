import { daysRange, localDate } from "@/lib/rides";

export const MIN_DATE = "1900-01-01";
export const MAX_DATE = "9998-12-31";
export const MIN_MONTH = MIN_DATE.slice(0, 7);
export const MAX_MONTH = MAX_DATE.slice(0, 7);

const utc = { timeZone: "UTC" } as const;
export const monthDay = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  ...utc,
});
export const monthYear = new Intl.DateTimeFormat("en", {
  month: "long",
  year: "numeric",
  ...utc,
});
export const longDay = new Intl.DateTimeFormat("en", {
  weekday: "long",
  month: "short",
  day: "numeric",
  ...utc,
});
export const fullDay = new Intl.DateTimeFormat("en", {
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
  ...utc,
});
export const weekday = new Intl.DateTimeFormat("en", {
  weekday: "long",
  ...utc,
});

export const WEEKDAYS = [
  ["Sun", "Sunday"],
  ["Mon", "Monday"],
  ["Tue", "Tuesday"],
  ["Wed", "Wednesday"],
  ["Thu", "Thursday"],
  ["Fri", "Friday"],
  ["Sat", "Saturday"],
] as const;

export type MonthCell = {
  date: string;
  inMonth: boolean;
  inBounds: boolean;
};

export const at = (date: string) => new Date(`${date}T12:00:00Z`);

export function inBounds(date: string) {
  return date >= MIN_DATE && date <= MAX_DATE;
}

export function validDate(value?: string) {
  if (typeof value !== "string") return undefined;
  try {
    localDate(value);
    return value;
  } catch {
    return undefined;
  }
}

export function shiftIsoDay(date: string, count: number) {
  const next = at(date);
  next.setUTCDate(next.getUTCDate() + count);
  return next.toISOString().slice(0, 10);
}

export function shiftMonth(month: string, deltaMonths: number) {
  const [year, mon] = month.split("-").map(Number);
  const next = new Date(Date.UTC(year, mon - 1 + deltaMonths, 1));
  return next.toISOString().slice(0, 7);
}

export function shiftByMonthsClamped(date: string, deltaMonths: number) {
  const [year, mon, day] = date.split("-").map(Number);
  const firstOfTarget = new Date(Date.UTC(year, mon - 1 + deltaMonths, 1));
  const targetYear = firstOfTarget.getUTCFullYear();
  const targetMonth = firstOfTarget.getUTCMonth();
  const daysInTarget = new Date(
    Date.UTC(targetYear, targetMonth + 1, 0),
  ).getUTCDate();
  const clampedDay = Math.min(day, daysInTarget);
  const iso = new Date(Date.UTC(targetYear, targetMonth, clampedDay))
    .toISOString()
    .slice(0, 10);
  if (iso < MIN_DATE || iso > MAX_DATE) return date;
  return iso;
}

export function monthGrid(month: string) {
  const [year, mon] = month.split("-").map(Number);
  const firstDow = new Date(Date.UTC(year, mon - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const totalCells = Math.ceil((firstDow + daysInMonth) / 7) * 7;
  const startMs = Date.UTC(year, mon - 1, 1 - firstDow);
  const cells: MonthCell[] = [];
  for (let index = 0; index < totalCells; index++) {
    const date = new Date(startMs + index * 86_400_000)
      .toISOString()
      .slice(0, 10);
    cells.push({
      date,
      inMonth: date.slice(0, 7) === month,
      inBounds: inBounds(date),
    });
  }
  const weeks: MonthCell[][] = [];
  for (let index = 0; index < cells.length; index += 7) {
    weeks.push(cells.slice(index, index + 7));
  }
  return {
    cells,
    weeks,
    start: cells[0].date,
    end: cells[cells.length - 1].date,
  };
}

export function visibleDaysRange(start: string, count: number, zone: string) {
  const clampedStart = start < MIN_DATE ? MIN_DATE : start;
  const rawEnd = shiftIsoDay(start, count);
  const clampedEnd = rawEnd > MAX_DATE ? MAX_DATE : rawEnd;
  const days = (at(clampedEnd).getTime() - at(clampedStart).getTime()) / 86_400_000;
  const range = daysRange(clampedStart, days, zone);
  if (rawEnd <= MAX_DATE) return range;
  // daysRange cannot parse the next year. Extend the query past the last
  // supported date's start so it includes that entire local day.
  return {
    from: range.from,
    until: new Date(Date.parse(range.until) + 48 * 3_600_000).toISOString(),
  };
}
