/**
 * Repeating entries: the date math (pure, no SQL) and the small runner that posts what's due.
 * Dates are 'YYYY-MM-DD'.
 */
import { nextMonth, shiftDay } from './months.js';

export const CADENCES = ['monthly', 'weekly', 'biweekly'] as const;
export type Cadence = (typeof CADENCES)[number];

/** A rule's schedule: monthly → day of the month 1–31; weekly/biweekly → weekday 0–6 (Sun–Sat). */
export interface Schedule {
  cadence: Cadence;
  day: number;
}

/** Most dates one rule posts in one call; the rest follow on the next call. */
export const MAX_OCCURRENCES = 400;

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** Days in a month (leap years included). */
export function daysInMonth(month: string): number {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** `day` of `month`, clamped to the month's last day (31 → Feb 28/29, Apr 30). */
export function dayInMonth(month: string, day: number): string {
  const d = Math.min(Math.max(1, day), daysInMonth(month));
  return `${month}-${String(d).padStart(2, '0')}`;
}

/** 0 = Sunday … 6 = Saturday. */
export const weekdayOf = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();

/** The schedule a rule gets from the first date it happens on. */
export function scheduleFrom(cadence: Cadence, date: string): Schedule {
  return { cadence, day: cadence === 'monthly' ? Number(date.slice(8, 10)) : weekdayOf(date) };
}

/**
 * The occurrence after `date`, where `date` is itself an occurrence (or the date the rule was
 * started from). Monthly uses the rule's own day, so Jan 31 → Feb 28 → Mar 31.
 */
export function advance(s: Schedule, date: string): string {
  switch (s.cadence) {
    case 'monthly': return dayInMonth(nextMonth(date.slice(0, 7)), s.day);
    case 'weekly': return shiftDay(date, 7);
    case 'biweekly': return shiftDay(date, 14);
  }
}

/** The first date on or after `date` that fits the schedule (biweekly: the first matching weekday). */
export function firstOnOrAfter(s: Schedule, date: string): string {
  if (s.cadence === 'monthly') {
    const here = dayInMonth(date.slice(0, 7), s.day);
    return here >= date ? here : dayInMonth(nextMonth(date.slice(0, 7)), s.day);
  }
  return shiftDay(date, (s.day - weekdayOf(date) + 7) % 7);
}

/** From `date` (an occurrence), step forward until on or after `today`, keeping the rhythm. */
export function catchUp(s: Schedule, date: string, today: string): string {
  let d = date;
  while (d < today) d = advance(s, d);
  return d;
}

/** Every occurrence from `start` up to and including `today`, at most `max`; plus where to resume. */
export function dueDates(s: Schedule, start: string, today: string, max = MAX_OCCURRENCES): { dates: string[]; next: string } {
  const dates: string[] = [];
  let d = start;
  while (d <= today && dates.length < max) {
    dates.push(d);
    d = advance(s, d);
  }
  return { dates, next: d };
}

/**
 * The dates a rule will post from `from` to `to` (both inclusive), given its next date (an
 * occurrence not posted yet). The same steps postRecurring takes (catchUp, then dueDates), so a
 * projection always matches what gets posted. At most `max`.
 */
export function occurrencesBetween(s: Schedule, nextDate: string, from: string, to: string, max = MAX_OCCURRENCES): string[] {
  if (to < from) return [];
  return dueDates(s, catchUp(s, nextDate, from), to, max).dates;
}

/** 1 → "1st", 22 → "22nd", 13 → "13th". */
export const ordinal = (n: number): string => {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
};

/** "Every month on the 1st", "Every week on Monday", "Every 2 weeks on Friday". */
export function scheduleLabel(s: Schedule): string {
  // The 31st is clamped to the month's end, so say so.
  if (s.cadence === 'monthly') return s.day === 31 ? 'Every month on the last day' : `Every month on the ${ordinal(s.day)}`;
  const day = WEEKDAYS[s.day] ?? '';
  return s.cadence === 'weekly' ? `Every week on ${day}` : `Every 2 weeks on ${day}`;
}

/** The "Repeat" select on the entry and Add money forms. */
export const REPEAT_OPTIONS: ReadonlyArray<{ value: 'never' | Cadence; label: string }> = [
  { value: 'never', label: 'Never' },
  { value: 'monthly', label: 'Every month' },
  { value: 'weekly', label: 'Every week' },
  { value: 'biweekly', label: 'Every 2 weeks' },
];

export interface PostResult {
  posted: number;
  skipped: Array<{ ruleId: number; date: string; error: string }>;
}

/**
 * Post what's due for one person and log anything skipped. Never throws (a page view or the
 * notifier tick must not fail because of a repeating entry). Used per signed-in request and
 * by the notifier for every person.
 */
export function runRecurring(
  repo: { postRecurring(today: string): PostResult },
  today: string,
  log: (msg: string) => void,
  who = '',
): PostResult {
  try {
    const r = repo.postRecurring(today);
    for (const s of r.skipped) log(`recurring: skipped rule ${s.ruleId} on ${s.date}${who ? ` for ${who}` : ''}: ${s.error}`);
    return r;
  } catch (err) {
    log(`recurring: failed${who ? ` for ${who}` : ''}: ${err instanceof Error ? err.message : String(err)}`);
    return { posted: 0, skipped: [] };
  }
}
