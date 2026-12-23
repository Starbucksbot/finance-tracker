import { Router } from 'express';
import type { RecurringKind } from '../db/repo.js';
import { monthLabel, monthStart, nextMonth, prevMonth, shiftDay, shiftMonth, shortDate, type Month } from '../months.js';
import { daysInMonth, occurrencesBetween, weekdayOf } from '../recurring.js';
import type { RouteCtx } from './ctx.js';
import { ruleTitle } from './recurring.js';

/** One repeating entry on a day: already posted by its rule, or still to come. */
export interface Bill {
  date: string;
  kind: RecurringKind;
  title: string;
  amountCents: number;
  categoryId: number | null;
  note: string;
  posted: boolean;
}

/** How far ahead the calendar goes. */
export const BILLS_MONTHS_AHEAD = 12;

const lastDay = (m: Month): string => `${m}-${String(daysInMonth(m)).padStart(2, '0')}`;
const byDate = (a: Bill, b: Bill): number =>
  a.date < b.date ? -1 : a.date > b.date ? 1 : Number(b.posted) - Number(a.posted) || a.title.localeCompare(b.title);

/**
 * What the person's running (not paused) rules will post from `from` to `to`, today on. The dates
 * come from src/recurring.ts, the same math postRecurring uses; a rule's next date is never posted
 * yet, so nothing here is also in postedBills.
 */
export function projectedBills(ctx: RouteCtx, from: string, to: string): Bill[] {
  const start = from < ctx.today() ? ctx.today() : from;
  if (to < start) return [];
  return ctx.repo.listRecurring()
    .filter((r) => !r.paused)
    .flatMap((r) => occurrencesBetween(r, r.nextDate, start, to).map((date): Bill => ({
      date,
      kind: r.kind,
      title: ruleTitle(r),
      amountCents: r.amountCents,
      categoryId: r.categoryId,
      note: r.note,
      posted: false,
    })))
    .sort(byDate);
}

/** What repeating rules actually posted from `from` to `to`, up to today. */
export function postedBills(ctx: RouteCtx, from: string, to: string): Bill[] {
  const end = to > ctx.today() ? ctx.today() : to;
  if (end < from) return [];
  return ctx.repo.recurringPostedBetween(from, end).map((e): Bill => ({
    date: e.date,
    kind: e.kind,
    title: ruleTitle(e),
    amountCents: e.amountCents,
    categoryId: e.categoryId,
    note: e.note,
    posted: true,
  }));
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** "Today", "Tomorrow", else the weekday ("Fri") — for dates within the coming week. */
export function soonLabel(date: string, today: string): string {
  if (date === today) return 'Today';
  if (date === shiftDay(today, 1)) return 'Tomorrow';
  return WEEKDAYS[weekdayOf(date)] ?? '';
}

/** Home's "Coming up" line: the next 7 days (today included), at most 3 items, and how many more. */
export function comingUp(ctx: RouteCtx): { items: Array<Bill & { when: string }>; more: number } {
  const today = ctx.today();
  const all = projectedBills(ctx, today, shiftDay(today, 6));
  return { items: all.slice(0, 3).map((b) => ({ ...b, when: soonLabel(b.date, today) })), more: Math.max(0, all.length - 3) };
}

export function billsRouter(ctx: RouteCtx): Router {
  const router = Router();

  router.get('/bills', (req, res) => {
    const today = ctx.today();
    const thisMonth = ctx.thisMonth();
    const last = shiftMonth(thisMonth, BILLS_MONTHS_AHEAD);
    const asked = ctx.monthOr(req.query['month']);
    const month = asked > last ? last : asked;
    const from = monthStart(month);
    const to = lastDay(month);
    const bills = [...postedBills(ctx, from, to), ...projectedBills(ctx, from, to)].sort(byDate);
    const total = (kind: RecurringKind): number => bills.filter((b) => b.kind === kind).reduce((s, b) => s + b.amountCents, 0);
    const days = Array.from({ length: daysInMonth(month) }, (_, i) => {
      const date = `${month}-${String(i + 1).padStart(2, '0')}`;
      const on = bills.filter((b) => b.date === date);
      return {
        date,
        day: i + 1,
        today: date === today,
        past: date < today,
        out: on.some((b) => b.kind === 'expense'),
        in: on.some((b) => b.kind === 'income'),
        save: on.some((b) => b.kind === 'deposit'),
        count: on.length,
      };
    });
    const groups: Array<{ date: string; label: string; bills: Bill[] }> = [];
    for (const b of bills) {
      const g = groups[groups.length - 1];
      if (g && g.date === b.date) g.bills.push(b);
      else groups.push({ date: b.date, label: b.date === today ? 'Today' : shortDate(b.date), bills: [b] });
    }
    res.render('bills', {
      title: 'Bills calendar',
      tab: 'more',
      month,
      monthTitle: monthLabel(month),
      prev: prevMonth(month),
      next: month < last ? nextMonth(month) : null,
      lead: weekdayOf(from),
      days,
      groups,
      outCents: total('expense'),
      inCents: total('income'),
      saveCents: total('deposit'),
      hasRules: ctx.repo.listRecurring().length > 0,
      shortDate,
    });
  });

  return router;
}
