/** Month strings are 'YYYY-MM'; dates are 'YYYY-MM-DD'. */
export type Month = string;

/** Years the app accepts. Anything outside is a typo or a crafted URL. */
const MIN_YEAR = 1970;
const MAX_YEAR = 2100;
const yearOk = (y: number): boolean => y >= MIN_YEAR && y <= MAX_YEAR;

export const isMonth = (s: string): boolean =>
  /^\d{4}-(0[1-9]|1[0-2])$/.test(s) && yearOk(Number(s.slice(0, 4)));

export function isDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  if (!yearOk(y)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Months since year 0, so month arithmetic is plain subtraction. */
const monthIndex = (month: Month): number => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;

/** How many months from `from` to `to` ('2026-12' → '2027-05' is 5). */
export const monthsBetween = (from: Month, to: Month): number => monthIndex(to) - monthIndex(from);

export function shiftMonth(month: Month, delta: number): Month {
  const idx = monthIndex(month) + delta;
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

/** Every IANA time zone this runtime knows, for the Settings picker. */
export const TIME_ZONES: readonly string[] = Intl.supportedValuesOf('timeZone');

/** True if `tz` is a time zone the runtime accepts (aliases like "US/Eastern" included). */
export function isTimeZone(tz: string): boolean {
  if (tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** "New York · Eastern Time" — a zone name people recognise. */
export function timeZoneLabel(tz: string): string {
  const city = (tz.split('/').pop() ?? tz).replace(/_/g, ' ');
  const name = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longGeneric' })
    .formatToParts(new Date(0))
    .find((p) => p.type === 'timeZoneName')?.value;
  return name && name !== city ? `${city} · ${name}` : city;
}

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

/** The hour of the day (0–23) in `tz`. */
export function hourIn(tz: string, now: Date = new Date()): number {
  const h = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' })
    .formatToParts(now)
    .find((p) => p.type === 'hour')?.value;
  return Number(h) % 24;
}

export const currentMonth = (tz: string, now: Date = new Date()): Month =>
  todayIn(tz, now).slice(0, 7);

const utcFmt = (opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...opts });

const asUtc = (date: string): Date => new Date(`${date}T00:00:00Z`);

/** 'YYYY-MM-DD' moved by `delta` days. */
export const shiftDay = (date: string, delta: number): string =>
  new Date(asUtc(date).getTime() + delta * 86_400_000).toISOString().slice(0, 10);
export const nextDay = (date: string): string => shiftDay(date, 1);

/** The last day of a month ('2026-02' → '2026-02-28'). */
export const lastDayOf = (m: Month): string => shiftDay(monthEnd(m), -1);

/** A moment as SQLite's datetime('now') writes it: 'YYYY-MM-DD HH:MM:SS' (UTC). */
export const sqlTime = (at: Date | number): string => new Date(at).toISOString().slice(0, 19).replace('T', ' ');

/** "March 2026" */
export function monthLabel(month: Month): string {
  return utcFmt({ month: 'long', year: 'numeric' }).format(asUtc(`${month}-01`));
}

/** "Today", "Yesterday", otherwise "Fri, Mar 14". */
export function dayLabel(date: string, today: string): string {
  if (date === today) return 'Today';
  if (date === shiftDay(today, -1)) return 'Yesterday';
  return utcFmt({ weekday: 'short', month: 'short', day: 'numeric' }).format(asUtc(date));
}

/** "Mar 14" */
export function shortDate(date: string): string {
  return utcFmt({ month: 'short', day: 'numeric' }).format(asUtc(date));
}

/** "Mar" */
export function monthShort(month: Month): string {
  return utcFmt({ month: 'short' }).format(asUtc(`${month}-01`));
}

/** "February" */
export function monthName(month: Month): string {
  return utcFmt({ month: 'long' }).format(asUtc(`${month}-01`));
}
