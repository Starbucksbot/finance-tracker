/**
 * Budgets: standing limits per expense category (migration 9), rollover, and the Home daily
 * amount. `readBudgetMonths` is the one place limits, carry and what's available are computed.
 */
import type { Db } from './index.js';
import { isMonth, monthEnd, monthRange, monthStart, prevMonth, shiftDay, type Month } from '../months.js';
import { occurrencesBetween, type Cadence } from '../recurring.js';
import { dailyAllowance, rolloverMonths, type Allowance, type BudgetMonth } from '../plan.js';
import { NET_SPENT, ownCategoryKind, type Uid } from './common.js';

export type BudgetStatus = 'none' | 'ok' | 'warn' | 'over';

export interface BudgetRow {
  categoryId: number;
  name: string;
  color: string;
  archived: boolean;
  spentCents: number;
  /** The limit in force this month (set this month or carried forward from an earlier one); null = none. */
  limitCents: number | null;
  /** The first month this value has been in force (rows repeating it don't count); null when there's no limit. */
  limitFrom: Month | null;
  /** Left over from last month and added on (rollover); 0 when off or nothing was left. */
  carryCents: number;
  /** limit + carry; null when there's no limit. Status and ratio are worked out from this. */
  availableCents: number | null;
  /** Rollover is on from this month (null = off). */
  rolloverFrom: Month | null;
  /** Rollover is on in this month (from `rolloverFrom`, before the month it was turned off again). */
  rolloverOn: boolean;
  /** spent / available, or null when no limit is set. */
  ratio: number | null;
  status: BudgetStatus;
}

/** One expense category's budget months (see `readBudgetMonths`). */
interface BudgetCategoryMonths {
  rolloverFrom: Month | null;
  /** Rollover is off again from this month on (null = no end). */
  rolloverUntil: Month | null;
  months: Array<BudgetMonth & { limitFrom: Month | null }>;
}

/** Green below 80 %, amber 80–100 %, red above 100 %. */
export function budgetStatus(spentCents: number, limitCents: number | null): BudgetStatus {
  if (limitCents === null) return 'none';
  const ratio = spentCents / limitCents;
  if (ratio > 1) return 'over';
  if (ratio >= 0.8) return 'warn';
  return 'ok';
}

/** The Home daily amount: the allowance, with spending today in budgeted categories only. */
export interface DailyAmount extends Allowance {
  spentTodayCents: number;
  /** Repeating bills in budgeted categories this month, set aside before the daily amount. */
  billsCents: number;
}

/**
 * The one place budgets are read. For each of this person's expense categories (archived ones
 * too), every month from `from` to `to`: the limit in force (the budgets row with the greatest
 * month ≤ that month; a NULL row means none from then on), what was spent, and the rollover
 * carry and available amount (src/plan.ts). With rollover on, months back to `rollover_from`
 * are read too so the carry is right; only `from`..`to` are returned.
 */
export function readBudgetMonths(db: Db, userId: number, from: Month, to: Month): Map<number, BudgetCategoryMonths> {
  const out = new Map<number, BudgetCategoryMonths>();
  if (from > to) return out;
  const cats = db.prepare(
    "SELECT id, rollover_from AS rolloverFrom, rollover_until AS rolloverUntil FROM categories WHERE user_id = ? AND kind = 'expense'",
  ).all(userId) as Array<{ id: number; rolloverFrom: Month | null; rolloverUntil: Month | null }>;
  if (cats.length === 0) return out;
  const startOf = (c: { rolloverFrom: Month | null }): Month =>
    c.rolloverFrom !== null && c.rolloverFrom < from ? c.rolloverFrom : from;
  const start = cats.reduce((m, c) => (startOf(c) < m ? startOf(c) : m), from);
  const rows = db.prepare(
    `SELECT b.category_id AS categoryId, b.month, b.limit_cents AS limitCents
     FROM budgets b JOIN categories c ON c.id = b.category_id
     WHERE c.user_id = ? AND c.kind = 'expense' AND b.month <= ?
     ORDER BY b.category_id, b.month`,
  ).all(userId, to) as Array<{ categoryId: number; month: Month; limitCents: number | null }>;
  // spending less refunds; refunds beyond what was spent that month don't make it negative
  const spent = db.prepare(
    `SELECT e.category_id AS categoryId, substr(e.date, 1, 7) AS month, SUM(${NET_SPENT}) AS cents
     FROM entries e WHERE e.user_id = ? AND e.kind IN ('expense','refund') AND e.date >= ? AND e.date < ?
     GROUP BY e.category_id, substr(e.date, 1, 7)`,
  ).all(userId, monthStart(start), monthEnd(to)) as Array<{ categoryId: number; month: Month; cents: number }>;
  const spentOf = new Map(spent.map((r) => [`${r.categoryId}:${r.month}`, Math.max(0, r.cents)]));
  const rowsOf = new Map<number, typeof rows>();
  for (const r of rows) {
    const list = rowsOf.get(r.categoryId);
    if (list) list.push(r);
    else rowsOf.set(r.categoryId, [r]);
  }
  for (const c of cats) {
    const list = rowsOf.get(c.id) ?? [];
    let i = -1; // the last row at or before the month being filled in
    let runFrom: Month | null = null; // the first month of the run of rows with the current value
    const months = monthRange(startOf(c), to).map((month) => {
      while (i + 1 < list.length && (list[i + 1] as (typeof list)[number]).month <= month) {
        i++;
        const next = list[i] as (typeof list)[number];
        // a row that repeats the value before it (e.g. one copied from last month) doesn't start a new run
        if (i === 0 || (list[i - 1] as (typeof list)[number]).limitCents !== next.limitCents) runFrom = next.month;
      }
      const row = i >= 0 ? list[i] : undefined;
      const limitCents = row?.limitCents ?? null;
      return { month, limitCents, spentCents: spentOf.get(`${c.id}:${month}`) ?? 0, limitFrom: limitCents === null ? null : runFrom };
    });
    const rolled = rolloverMonths(months, c.rolloverFrom, c.rolloverUntil);
    out.set(c.id, {
      rolloverFrom: c.rolloverFrom,
      rolloverUntil: c.rolloverUntil,
      months: rolled.map((m, k) => ({ ...m, limitFrom: (months[k] as (typeof months)[number]).limitFrom })).filter((m) => m.month >= from),
    });
  }
  return out;
}

/** What's available in `month` summed over the categories with a limit (0 = no budgets). */
export function monthBudgetOf(db: Db, userId: number, month: Month): number {
  let n = 0;
  for (const b of readBudgetMonths(db, userId, month, month).values()) n += b.months[0]?.availableCents ?? 0;
  return n;
}

/** The entries repeating expense rules were set up from (typed in, so recurring_id is NULL). */
const FIRST_ENTRIES = `SELECT first_entry_id FROM recurring WHERE user_id = ? AND kind = 'expense' AND first_entry_id IS NOT NULL`;

/** One repeating bill in a month (see `repeatBillsOf`). */
interface RepeatBill {
  date: string;
  cents: number;
  /** Not entered yet: a repeat of a running rule still to be posted. */
  due: boolean;
  /** The rule's note (still-due bills only; '' otherwise). */
  note: string;
}

/**
 * Repeating bills in `month`, per category, by date: repeats of running expense rules dated in the
 * month, entered already or still due, and the entry each rule was set up from (a bill too).
 */
function repeatBillsOf(db: Db, userId: number, month: Month): Map<number, RepeatBill[]> {
  const end = shiftDay(monthEnd(month), -1);
  const out = new Map<number, RepeatBill[]>();
  const add = (categoryId: number, bill: RepeatBill): void => {
    const list = out.get(categoryId) ?? [];
    list.push(bill);
    out.set(categoryId, list);
  };
  const posted = db.prepare(
    `SELECT category_id AS categoryId, date, SUM(amount_cents) AS cents FROM entries
     WHERE user_id = ? AND kind = 'expense' AND (recurring_id IS NOT NULL OR id IN (${FIRST_ENTRIES})) AND date >= ? AND date <= ?
     GROUP BY category_id, date`,
  ).all(userId, userId, monthStart(month), end) as Array<{ categoryId: number; date: string; cents: number }>;
  for (const r of posted) add(r.categoryId, { date: r.date, cents: r.cents, due: false, note: '' });
  const rules = db.prepare(
    `SELECT id, category_id AS categoryId, amount_cents AS amountCents, note, cadence, day, next_date AS nextDate
     FROM recurring WHERE user_id = ? AND kind = 'expense' AND paused = 0 AND next_date <= ?`,
  ).all(userId, end) as Array<{ id: number; categoryId: number; amountCents: number; note: string; cadence: Cadence; day: number; nextDate: string }>;
  for (const r of rules) {
    for (const date of occurrencesBetween(r, r.nextDate, monthStart(month), end)) {
      add(r.categoryId, { date, cents: r.amountCents, due: true, note: r.note });
    }
  }
  for (const list of out.values()) list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

/** A repeating bill not entered yet (Budgets: "still to come"). */
export interface BillToCome {
  date: string;
  cents: number;
  /** The rule's note ('' when it has none). */
  note: string;
}

/**
 * The repeating bills still to come in `month`, per category, by date: the same bills the daily
 * amount sets aside (`repeatBillsOf`), less the ones already entered. Repeats up to today are
 * posted on each request, so these are the ones due later.
 */
export function billsToComeOf(db: Db, userId: number, month: Month): Map<number, BillToCome[]> {
  const out = new Map<number, BillToCome[]>();
  for (const [categoryId, list] of repeatBillsOf(db, userId, month)) {
    const due = list.filter((b) => b.due).map(({ date, cents, note }) => ({ date, cents, note }));
    if (due.length > 0) out.set(categoryId, due);
  }
  return out;
}

/** The budget line on Home's chart: everyday money for the month and the repeating bills set aside, by date. */
export interface MonthPlan {
  /** What's available in the budgeted categories less the bills set aside (spread over the month). */
  everydayCents: number;
  /** Repeating bills set aside, by date (each category's bills up to what's available in it). */
  bills: Array<{ date: string; cents: number }>;
}

/**
 * The same split the daily amount uses (`budgetedAllowance`), for any month: null when no
 * category has a limit in `month`.
 */
export function monthPlanOf(db: Db, userId: number, month: Month): MonthPlan | null {
  const bills = repeatBillsOf(db, userId, month);
  let everyday = 0;
  let any = false;
  const set: Array<{ date: string; cents: number }> = [];
  for (const [categoryId, b] of readBudgetMonths(db, userId, month, month)) {
    const available = b.months[0]?.availableCents ?? null;
    if (available === null) continue;
    any = true;
    let room = Math.max(0, available);
    for (const bill of bills.get(categoryId) ?? []) {
      const cents = Math.min(room, bill.cents);
      if (cents <= 0) break;
      set.push({ date: bill.date, cents });
      room -= cents;
    }
    everyday += room;
  }
  return any ? { everydayCents: everyday, bills: set } : null;
}

/**
 * The one daily-amount rule (the Home card). It is about everyday spending, so
 * repeating bills are set aside: in each category with a limit this month, what's available
 * (limit + rollover) less every repeat of a running repeating expense this month (the ones
 * already entered and the ones still to come) is the category's everyday money, and only
 * spending entered by hand (or imported) counts against it, less refunds. The entry a repeating
 * rule was set up from (recurring.first_entry_id) is one of its bills, not everyday spending. Spending in categories
 * without a limit is left out. `billsCents` is what was set aside.
 */
export function budgetedAllowance(db: Db, userId: number, today: string): DailyAmount {
  const month = today.slice(0, 7);
  const bills = new Map([...repeatBillsOf(db, userId, month)].map(([id, list]) => [id, list.reduce((n, b) => n + b.cents, 0)]));
  let monthBudget = 0;
  let billsCents = 0;
  const budgeted = new Set<number>();
  for (const [categoryId, b] of readBudgetMonths(db, userId, month, month)) {
    const available = b.months[0]?.availableCents ?? null;
    if (available === null) continue;
    const set = Math.min(available, bills.get(categoryId) ?? 0);
    monthBudget += available - set;
    billsCents += set;
    budgeted.add(categoryId);
  }
  const rows = db.prepare(
    `SELECT e.category_id AS categoryId,
            SUM(CASE WHEN e.date < ? THEN ${NET_SPENT} ELSE 0 END) AS beforeCents,
            SUM(CASE WHEN e.date = ? THEN ${NET_SPENT} ELSE 0 END) AS todayCents
     FROM entries e WHERE e.user_id = ? AND e.kind IN ('expense','refund') AND e.recurring_id IS NULL
       AND e.id NOT IN (${FIRST_ENTRIES}) AND e.date >= ? AND e.date <= ?
     GROUP BY e.category_id`,
  ).all(today, today, userId, userId, monthStart(month), today) as Array<{ categoryId: number; beforeCents: number; todayCents: number }>;
  let spentBefore = 0;
  let spentToday = 0;
  for (const r of rows) {
    if (!budgeted.has(r.categoryId)) continue;
    // Like readBudgetMonths, a category's spending never goes below 0: a refund bigger than this
    // month's spending (for something bought last month) doesn't add money beyond the budget.
    const before = Math.max(0, r.beforeCents);
    spentBefore += before;
    spentToday += Math.max(0, r.beforeCents + r.todayCents) - before;
  }
  return { ...dailyAllowance(monthBudget, spentBefore, spentToday, today), spentTodayCents: spentToday, billsCents };
}

/** Budget methods of a person's repo. */
export function budgetMethods(db: Db, uid: Uid) {
  const budgetMonths = (from: Month, to: Month): Map<number, BudgetCategoryMonths> => readBudgetMonths(db, uid(), from, to);
  /** The limit in force for a category in `month` (null = none). */
  const limitIn = (categoryId: number, month: Month): number | null =>
    budgetMonths(month, month).get(categoryId)?.months[0]?.limitCents ?? null;
  const ownCategoryKindOf = (id: number) => ownCategoryKind(db, uid(), id);

  const self = {
    // ---- budgets ----
    /**
     * A limit for an expense category from `month` on (until a later month has its own);
     * null = no limit from `month` on (earlier months keep theirs). A value equal to what's
     * already in force from before `month` removes `month`'s row instead of repeating it.
     * False if the category isn't this person's expense category.
     */
    setBudget(categoryId: number, month: Month, limitCents: number | null): boolean {
      return db.transaction(() => {
        if (ownCategoryKindOf(categoryId) !== 'expense' || !isMonth(month)) return false;
        if (limitCents === limitIn(categoryId, prevMonth(month))) {
          db.prepare('DELETE FROM budgets WHERE category_id = ? AND month = ?').run(categoryId, month);
        } else {
          db.prepare(
            `INSERT INTO budgets (category_id, month, limit_cents) VALUES (?, ?, ?)
             ON CONFLICT (category_id, month) DO UPDATE SET limit_cents = excluded.limit_cents`,
          ).run(categoryId, month, limitCents);
        }
        return true;
      })();
    },

    /** "Remove limit": no limit from `month` on. */
    clearBudget(categoryId: number, month: Month): boolean {
      return self.setBudget(categoryId, month, null);
    },

    /**
     * No limit from `month` on, whatever was set for later months (a category being archived).
     * Earlier months keep theirs.
     */
    endBudget(categoryId: number, month: Month): boolean {
      return db.transaction(() => {
        if (ownCategoryKindOf(categoryId) !== 'expense' || !isMonth(month)) return false;
        db.prepare('DELETE FROM budgets WHERE category_id = ? AND month > ?').run(categoryId, month);
        return self.setBudget(categoryId, month, null);
      })();
    },

    /**
     * Rollover for an expense category from `month` on. Turning it on keeps an earlier start (so
     * the chain isn't restarted) and clears an end at or before `month`; an end further back than
     * `month` restarts the chain at `month` (one stretch is kept). Turning it off ends it from
     * `month` on: earlier months keep their carry; when it started in `month` or later it's off
     * altogether. `month` null turns it off for every month. False if the category isn't this
     * person's expense category.
     */
    setRollover(categoryId: number, month: Month | null, on = true): boolean {
      if (month === null) {
        return db.prepare("UPDATE categories SET rollover_from = NULL, rollover_until = NULL WHERE id = ? AND user_id = ? AND kind = 'expense'")
          .run(categoryId, uid()).changes > 0;
      }
      if (!isMonth(month)) return false;
      return db.transaction((): boolean => {
        const c = db.prepare(
          "SELECT rollover_from AS rf, rollover_until AS ru FROM categories WHERE id = ? AND user_id = ? AND kind = 'expense'",
        ).get(categoryId, uid()) as { rf: Month | null; ru: Month | null } | undefined;
        if (!c) return false;
        let from = c.rf;
        let until = c.ru;
        if (on) {
          if (from === null || (until !== null && until < month)) {
            from = month;
            until = null;
          } else {
            if (month < from) from = month;
            if (until !== null && until <= month) until = null;
          }
        } else if (from !== null) {
          if (from >= month) {
            from = null;
            until = null;
          } else if (until === null || until > month) {
            until = month;
          }
        }
        db.prepare('UPDATE categories SET rollover_from = ?, rollover_until = ? WHERE id = ? AND user_id = ?')
          .run(from, until, categoryId, uid());
        return true;
      })();
    },

    /** Expense categories for the month; archived ones only if they have spending or a limit. */
    budgetProgress(month: Month): BudgetRow[] {
      const cats = db.prepare(
        `SELECT id AS categoryId, name, color, archived FROM categories
         WHERE user_id = ? AND kind = 'expense' ORDER BY name COLLATE NOCASE`,
      ).all(uid()) as Array<{ categoryId: number; name: string; color: string; archived: number }>;
      const budgets = budgetMonths(month, month);
      return cats.flatMap((c) => {
        const b = budgets.get(c.categoryId);
        const m = b?.months[0];
        if (!b || !m) return [];
        if (c.archived === 1 && m.spentCents === 0 && m.limitCents === null) return [];
        return [{
          ...c,
          archived: c.archived === 1,
          spentCents: m.spentCents,
          limitCents: m.limitCents,
          limitFrom: m.limitFrom,
          carryCents: m.carryCents,
          availableCents: m.availableCents,
          rolloverFrom: b.rolloverFrom,
          rolloverOn: b.rolloverFrom !== null && b.rolloverFrom <= month && (b.rolloverUntil === null || month < b.rolloverUntil),
          ratio: m.availableCents === null ? null : m.spentCents / m.availableCents,
          status: budgetStatus(m.spentCents, m.availableCents),
        }];
      });
    },

    /** Sum of what's available this month over the categories with a limit (0 = no budgets). */
    monthBudgetCents(month: Month): number {
      return monthBudgetOf(db, uid(), month);
    },

    /**
     * Home's "left today": the month budget is what's available (limit + rollover) over the
     * categories with a limit this month; only spending in those categories counts.
     */
    dailyAmount(today: string): DailyAmount {
      return budgetedAllowance(db, uid(), today);
    },

    /** Repeating bills still to come in `month`, per category (see `billsToComeOf`). */
    billsToCome(month: Month): Map<number, BillToCome[]> {
      return billsToComeOf(db, uid(), month);
    },

    /** Home's budget line for `month` (null = no category has a limit then). */
    monthPlan(month: Month): MonthPlan | null {
      return monthPlanOf(db, uid(), month);
    },
  };
  return self;
}

export type BudgetMethods = ReturnType<typeof budgetMethods>;
