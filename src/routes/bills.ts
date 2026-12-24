import { Router } from 'express';
import { isDebt, type RecurringKind } from '../db/repo.js';
import { lastDayOf, monthLabel, monthStart, nextMonth, prevMonth, shiftDay, shiftMonth, shortDate } from '../months.js';
import { paletteClass } from '../palette.js';
import { dueState, monthlyInterest } from '../plan.js';
import { daysInMonth, occurrencesBetween, weekdayOf } from '../recurring.js';
import type { RouteCtx } from './ctx.js';
import { ruleTitle } from './recurring.js';

/**
 * One bill on a day: a repeating entry (already posted by its rule, or still to come), or a
 * card or loan payment (made, or due on its due day at the planned payment, else the minimum).
 */
export interface Bill {
  date: string;
  kind: RecurringKind | 'payment';
  title: string;
  amountCents: number;
  categoryId: number | null;
  note: string;
  posted: boolean;
  /** Payments: the card's or loan's colour class (pc-<n>), '' for none. */
  colorClass?: string;
}

/** How far ahead the calendar goes. */
export const BILLS_MONTHS_AHEAD = 12;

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

/**
 * Card and loan payments due from `from` to `to`, today on: on each one's due day, at the
 * planned payment (else the minimum), worked out month by month the way the payoff estimate is
 * (pay, then next month's interest), so the last one is only what's left and none come after
 * it. One already covered by a payment is left out (dueState in plan.ts, the rule the rows and
 * reminders use: a payment since the due date before it); this month's, when its due day has
 * passed unpaid, is left out too, and what it would have paid stays owed. Cards and loans
 * without a due day or a payment amount, or with nothing owed, have none.
 */
export function dueDebtPayments(ctx: RouteCtx, from: string, to: string): Bill[] {
  const today = ctx.today();
  const start = from < today ? today : from;
  if (to < start) return [];
  const thisMonth = today.slice(0, 7);
  const dates = new Map<number, string[]>();
  for (const p of ctx.repo.debtPaymentsBetween(monthStart(prevMonth(thisMonth)), today)) {
    dates.set(p.accountId, [...(dates.get(p.accountId) ?? []), p.date]);
  }
  const bills: Bill[] = [];
  for (const a of ctx.repo.listAccounts(today)) {
    const pay = a.planCents ?? a.minCents;
    if (!isDebt(a.kind) || a.dueDay === null || pay === null || a.balanceCents <= 0) continue;
    let owed = a.balanceCents;
    const st = dueState(today, a.dueDay, dates.get(a.id) ?? [], a.addedOn);
    const covered = new Set<string>(); // months whose payment is already made
    if (!st.passed && st.due.slice(0, 7) !== thisMonth) covered.add(thisMonth);
    if (st.paid) covered.add(st.due.slice(0, 7));
    for (let m = thisMonth, n = 0; m <= to.slice(0, 7) && owed > 0 && n < 600; m = nextMonth(m), n++) {
      if (covered.has(m)) continue; // already paid
      const amount = Math.min(pay, owed);
      const date = `${m}-${String(Math.min(a.dueDay, daysInMonth(m))).padStart(2, '0')}`;
      if (m === thisMonth && date < today) {
        // This month's due day has passed with nothing paid: it wasn't paid, so the whole
        // balance (and next month's interest on it) carries into next month.
        owed += monthlyInterest(owed, a.aprBp);
        continue;
      }
      if (date >= start && date <= to) {
        bills.push({
          date, kind: 'payment', title: `${a.name} payment`, amountCents: amount, categoryId: null,
          note: '', posted: false, colorClass: paletteClass(a.color),
        });
      }
      owed -= amount;
      owed += monthlyInterest(owed, a.aprBp);
    }
  }
  return bills;
}

/** Card and loan payments made from `from` to `to`, up to today. */
export function madeDebtPayments(ctx: RouteCtx, from: string, to: string): Bill[] {
  const end = to > ctx.today() ? ctx.today() : to;
  if (end < from) return [];
  return ctx.repo.debtPaymentsBetween(from, end).map((p): Bill => ({
    date: p.date, kind: 'payment', title: `${p.accountName} payment`, amountCents: p.amountCents, categoryId: null,
    note: p.note, posted: true, colorClass: paletteClass(p.accountColor),
  }));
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
  const to = shiftDay(today, 6);
  const all = [...projectedBills(ctx, today, to), ...dueDebtPayments(ctx, today, to)].sort(byDate);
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
    const to = lastDayOf(month);
    const bills = [
      ...postedBills(ctx, from, to), ...projectedBills(ctx, from, to),
      ...madeDebtPayments(ctx, from, to), ...dueDebtPayments(ctx, from, to),
    ].sort(byDate);
    const total = (...kinds: Bill['kind'][]): number => bills.filter((b) => kinds.includes(b.kind)).reduce((s, b) => s + b.amountCents, 0);
    const days = Array.from({ length: daysInMonth(month) }, (_, i) => {
      const date = `${month}-${String(i + 1).padStart(2, '0')}`;
      const on = bills.filter((b) => b.date === date);
      return {
        date,
        day: i + 1,
        today: date === today,
        past: date < today,
        out: on.some((b) => b.kind === 'expense' || b.kind === 'payment'),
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
    // Back goes where the person came from: Home's "Coming up", Repeating entries, or More.
    const cameFrom = req.query['from'] === 'home' || req.query['from'] === 'recurring' ? req.query['from'] : null;
    const back = cameFrom === 'home' ? { href: '/', label: 'Home' }
      : cameFrom === 'recurring' ? { href: '/recurring', label: 'Repeating entries' }
      : { href: '/more', label: 'More' };
    res.render('bills', {
      title: 'Bills calendar',
      tab: cameFrom === 'home' ? 'overview' : 'more',
      back,
      fromQuery: cameFrom ? `&from=${cameFrom}` : '',
      month,
      monthTitle: monthLabel(month),
      prev: prevMonth(month),
      next: month < last ? nextMonth(month) : null,
      lead: weekdayOf(from),
      days,
      groups,
      outCents: total('expense', 'payment'),
      inCents: total('income'),
      saveCents: total('deposit'),
      hasRules: ctx.repo.listRecurring().length > 0
        || ctx.repo.listAccounts(today).some((a) => isDebt(a.kind) && a.dueDay !== null),
      shortDate,
    });
  });

  return router;
}
