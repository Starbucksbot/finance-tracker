// Money math with no database: debt payoff, goal progress, the daily spending allowance.
// All amounts are integer cents. Interest works the way the app adds it: on the 1st of each
// month the balance grows by balance × APR / 12. A balance shown today already has this
// month's interest in it, so a projection pays first, then adds next month's interest.

import { monthsBetween, shiftMonth, type Month } from './months.js';

/** Interest for one month on `owedCents` at `aprBp` basis points a year (24.99 % = 2499). */
export const monthlyInterest = (owedCents: number, aprBp: number): number =>
  owedCents > 0 && aprBp > 0 ? Math.round((owedCents * aprBp) / 120_000) : 0;

/**
 * One month's interest on savings at `apyBp` APY (4.00 % = 400). The monthly rate is chosen so
 * twelve months compounded give exactly the APY: (1 + APY)^(1/12) − 1. Nothing on a balance ≤ 0.
 */
export const savingsInterest = (balanceCents: number, apyBp: number): number =>
  balanceCents > 0 && apyBp > 0 ? Math.round(balanceCents * ((1 + apyBp / 10_000) ** (1 / 12) - 1)) : 0;

/**
 * The average daily balance over a month of `days` days: `startCents` held from the 1st, and
 * each change counted from its own day on (a change on day d is there for days − d + 1 days).
 * Savings interest is paid on this, so money that came in on the 31st earns one day's worth,
 * not a whole month's. Rounded down.
 */
export function averageDailyBalance(startCents: number, changes: ReadonlyArray<{ day: number; cents: number }>, days: number): number {
  let total = startCents * days;
  for (const c of changes) total += c.cents * (days - Math.min(days, Math.max(1, c.day)) + 1);
  return Math.floor(total / days);
}

/** No plan that takes longer than this is shown as a date. */
const MAX_PAYOFF_MONTHS = 600;

/**
 * Months until `owedCents` is paid off paying `paymentCents` each month. 0 when nothing is owed.
 * null when the payment never gets there: it doesn't cover the interest, or it takes longer
 * than `horizon` months (default 50 years).
 */
export function monthsToPayoff(
  owedCents: number,
  aprBp: number,
  paymentCents: number,
  horizon = MAX_PAYOFF_MONTHS,
): number | null {
  if (owedCents <= 0) return 0;
  if (paymentCents <= 0) return null;
  let owed = owedCents;
  for (let m = 1; m <= horizon; m++) {
    owed -= paymentCents;
    if (owed <= 0) return m;
    const interest = monthlyInterest(owed, aprBp);
    if (interest >= paymentCents) return null; // it would never shrink
    owed += interest;
  }
  return null;
}

/** The smallest monthly payment that clears `owedCents` within `months` months. */
export function paymentFor(owedCents: number, aprBp: number, months: number): number {
  if (owedCents <= 0) return 0;
  const n = Math.max(1, Math.floor(months));
  const fits = (p: number): boolean => monthsToPayoff(owedCents, aprBp, p, n) !== null;
  // Paying it all at once always fits; a bigger payment never takes longer. Binary search.
  let lo = Math.max(1, Math.ceil(owedCents / n));
  let hi = owedCents;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Months from `from` to `to` counting both ends ('2026-12' → '2027-05' is 6). At least 1. */
export const monthsInclusive = (from: Month, to: Month): number => Math.max(1, monthsBetween(from, to) + 1);

export interface DebtPlan {
  /** What's paid each month in this projection: the planned payment, else the minimum. */
  paymentCents: number | null;
  /** Months left at that payment; null = never at this payment (or no payment set). */
  months: number | null;
  /** The month the last payment lands, e.g. '2027-05'. */
  doneBy: Month | null;
  /** This month's interest at the current balance. */
  interestCents: number;
}

export function debtPlan(
  owedCents: number,
  aprBp: number,
  planCents: number | null,
  minCents: number | null,
  thisMonth: Month,
): DebtPlan {
  const paymentCents = planCents ?? minCents;
  const months = paymentCents === null ? null : monthsToPayoff(owedCents, aprBp, paymentCents);
  return {
    paymentCents,
    months,
    doneBy: months === null ? null : months === 0 ? thisMonth : shiftMonth(thisMonth, months - 1),
    interestCents: monthlyInterest(owedCents, aprBp),
  };
}

export type GoalStatus = 'done' | 'on_track' | 'behind' | 'no_date';

export interface GoalProgress {
  /** 0–1. */
  pct: number;
  status: GoalStatus;
  /** Monthly amount needed to make the date (payment for payoff, saving for save). null if done or no date. */
  neededCents: number | null;
}

/** Paying a debt down to zero, ideally by `byMonth`. */
export function payoffProgress(
  startCents: number,
  owedCents: number,
  aprBp: number,
  paymentCents: number | null,
  byMonth: Month | null,
  thisMonth: Month,
): GoalProgress {
  if (owedCents <= 0) return { pct: 1, status: 'done', neededCents: null };
  const pct = startCents > 0 ? clamp01((startCents - owedCents) / startCents) : 0;
  if (!byMonth) return { pct, status: 'no_date', neededCents: null };
  const monthsLeft = monthsInclusive(thisMonth, byMonth);
  const neededCents = byMonth < thisMonth ? owedCents : paymentFor(owedCents, aprBp, monthsLeft);
  const months = paymentCents === null ? null : monthsToPayoff(owedCents, aprBp, paymentCents, Math.max(MAX_PAYOFF_MONTHS, monthsLeft));
  const onTrack = byMonth >= thisMonth && months !== null && months <= monthsLeft;
  return { pct, status: onTrack ? 'on_track' : 'behind', neededCents };
}

/**
 * Saving up to `targetCents`, ideally by `byMonth`. There's no saving plan to project from, so
 * "on track" means: at least as far along as an even pace from the start would be by now.
 */
export function saveProgress(
  targetCents: number,
  savedCents: number,
  byMonth: Month | null,
  startMonth: Month,
  thisMonth: Month,
): GoalProgress {
  if (savedCents >= targetCents) return { pct: 1, status: 'done', neededCents: null };
  const pct = clamp01(savedCents / targetCents);
  if (!byMonth) return { pct, status: 'no_date', neededCents: null };
  const left = targetCents - Math.max(0, savedCents);
  const monthsLeft = byMonth < thisMonth ? 1 : monthsInclusive(thisMonth, byMonth);
  const neededCents = Math.ceil(left / monthsLeft);
  const total = monthsInclusive(startMonth, byMonth);
  const elapsed = Math.min(total, monthsInclusive(startMonth, thisMonth) - 1);
  const onTrack = byMonth >= thisMonth && pct >= elapsed / total;
  return { pct, status: onTrack ? 'on_track' : 'behind', neededCents };
}

export interface Allowance {
  /** Sum of this month's category budgets; 0 = no budgets set (no allowance). */
  monthBudgetCents: number;
  /** Even share of what's left of the budget for each remaining day, today included. */
  dailyCents: number | null;
  /** dailyCents − spent today. Below zero = over for today. */
  leftTodayCents: number | null;
  /** Days left in the month, today included. */
  daysLeft: number;
}

/**
 * The one daily-allowance rule: (budget left at the start of today ÷ days left including today)
 * − spent today.
 */
export function dailyAllowance(
  monthBudgetCents: number,
  spentBeforeTodayCents: number,
  spentTodayCents: number,
  today: string,
): Allowance {
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const daysLeft = daysInMonth - d + 1;
  if (monthBudgetCents <= 0) return { monthBudgetCents: 0, dailyCents: null, leftTodayCents: null, daysLeft };
  const dailyCents = Math.max(0, Math.floor((monthBudgetCents - spentBeforeTodayCents) / daysLeft));
  return { monthBudgetCents, dailyCents, leftTodayCents: dailyCents - spentTodayCents, daysLeft };
}

/** One month of one expense category's budget, as stored and as spent. */
export interface BudgetMonthIn {
  month: Month;
  /** The limit in force that month (the latest budgets row at or before it); null = none. */
  limitCents: number | null;
  spentCents: number;
}

export interface BudgetMonth extends BudgetMonthIn {
  /** Left over from last month and added to this one (0 when rollover is off or nothing was left). */
  carryCents: number;
  /** limit + carry; null when there's no limit. What status, alerts, badges and the allowance use. */
  availableCents: number | null;
}

/**
 * Rollover along consecutive months, oldest first. With rollover on from `rolloverFrom`:
 * carry(rolloverFrom) = 0, and for each later month carry = max(0, available − spent) of the month
 * before; a month with no limit ends the chain (the next month starts again from 0). Only unspent
 * money carries: going over never lowers the next month. Months before `rolloverFrom` (or all of
 * them when it's null) carry nothing. The list must start no later than `rolloverFrom` for months
 * after it to get their carry; a gap in the list is treated as a reset. With `rolloverUntil`,
 * rollover is off again from that month on (it carries nothing, nor does any month after it).
 */
export function rolloverMonths(
  months: readonly BudgetMonthIn[],
  rolloverFrom: Month | null,
  rolloverUntil: Month | null = null,
): BudgetMonth[] {
  const out: BudgetMonth[] = [];
  let prev: BudgetMonth | undefined;
  for (const m of months) {
    let carryCents = 0;
    if (rolloverFrom !== null && m.month > rolloverFrom && (rolloverUntil === null || m.month < rolloverUntil)
        && prev !== undefined && prev.availableCents !== null
        && shiftMonth(prev.month, 1) === m.month) {
      carryCents = Math.max(0, prev.availableCents - prev.spentCents);
    }
    const cur: BudgetMonth = {
      ...m,
      carryCents: m.limitCents === null ? 0 : carryCents,
      availableCents: m.limitCents === null ? null : m.limitCents + carryCents,
    };
    out.push(cur);
    prev = cur;
  }
  return out;
}

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

/** A due day's date in a month ('YYYY-MM-DD'); past the month's end it falls on the last day (31 → Feb 28). */
export function dueDateIn(month: Month, dueDay: number): string {
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  return `${month}-${String(Math.min(dueDay, last)).padStart(2, '0')}`;
}

/** Where a card's or loan's next payment stands (see dueState). */
export interface DueState {
  /** The due date that matters now: this month's, or next month's once this month's was met. */
  due: string;
  /** A payment made since the due date before `due` (up to today) covers it. */
  paid: boolean;
  /** This month's due date went by with nothing paid since the one before it. */
  passed: boolean;
  /** The due date after `due`. */
  next: string;
}

/**
 * Which due date a card or loan is working towards, and whether it's paid. A payment covers a due
 * date when it's dated after the due date before it, up to and including it: paying on Dec 30 for
 * a card due on the 3rd covers Jan 3. A payment after a due date that nothing covered is a late
 * payment of that one (only a second one counts towards the next). Payments after today
 * (scheduled ones) don't count yet. The same rule is used by the rows, the bills calendar and
 * the due-date reminders, so they always agree. `paymentDates`: that account's payments, at
 * least from the start of last month.
 */
export function dueState(today: string, dueDay: number, paymentDates: string[], addedOn?: string): DueState {
  const month = today.slice(0, 7);
  const prev = dueDateIn(shiftMonth(month, -1), dueDay);
  const cur = dueDateIn(month, dueDay);
  const next = dueDateIn(shiftMonth(month, 1), dueDay);
  const pays = paymentDates.filter((d) => d <= today);
  const count = (after: string, upTo: string): number => pays.filter((d) => d > after && d <= upTo).length;
  if (today <= cur) return { due: cur, paid: count(prev, today) > 0, passed: false, next };
  const onTime = count(prev, cur) > 0;
  const since = count(cur, today);
  if (!onTime && since === 0) {
    // Nothing paid, but this month's due date came before the card or loan was added here: it
    // isn't a missed payment as far as the app knows, so the next due date is the one to pay.
    if (addedOn && addedOn <= today && cur < addedOn) return { due: next, paid: false, passed: false, next: dueDateIn(shiftMonth(month, 2), dueDay) };
    return { due: cur, paid: false, passed: true, next };
  }
  return { due: next, paid: since > (onTime ? 0 : 1), passed: false, next: dueDateIn(shiftMonth(month, 2), dueDay) };
}
