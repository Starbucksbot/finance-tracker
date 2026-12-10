/** Month strings are 'YYYY-MM'; dates are 'YYYY-MM-DD'. */
export type Month = string;

export const isMonth = (s: string): boolean => /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

export function isDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function shiftMonth(month: Month, delta: number): Month {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + delta;
  const year = String(Math.floor(idx / 12)).padStart(4, '0');
  return `${year}-${String((idx % 12) + 1).padStart(2, '0')}`;
}

export const prevMonth = (m: Month): Month => shiftMonth(m, -1);
export const nextMonth = (m: Month): Month => shiftMonth(m, 1);

/** Inclusive range. Empty if from > to. */
export function monthRange(from: Month, to: Month): Month[] {
  const out: Month[] = [];
  for (let m = from; m <= to; m = nextMonth(m)) out.push(m);
  return out;
}

/** The `n` months ending at (and including) `end`, oldest first. */
export function lastMonths(end: Month, n = 12): Month[] {
  return monthRange(shiftMonth(end, -(n - 1)), end);
}

export const monthStart = (m: Month): string => `${m}-01`;
/** Exclusive upper bound for `date < ?` queries. */
export const monthEnd = (m: Month): string => `${nextMonth(m)}-01`;

/** Today's date in the given IANA zone. `now` is injectable for tests. */
export function todayIn(tz: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export const currentMonth = (tz: string, now: Date = new Date()): Month =>
  todayIn(tz, now).slice(0, 7);
