import type { Db } from './index.js';
import { MAX_CENTS } from '../money.js';
import { isMonth, lastMonths, monthEnd, monthStart, nextDay, nextMonth, prevMonth, type Month } from '../months.js';
import {
  dailyAllowance,
  debtPlan,
  monthlyInterest,
  savingsInterest,
  payoffProgress,
  saveProgress,
  type Allowance,
  type DebtPlan,
  type GoalProgress,
} from '../plan.js';

export type Kind = 'expense' | 'income';

export interface Category {
  id: number;
  name: string;
  kind: Kind;
  color: string;
  archived: boolean;
}

export interface Entry {
  id: number;
  date: string;
  amountCents: number;
  categoryId: number;
  note: string;
  categoryName: string;
  categoryKind: Kind;
  categoryColor: string;
}

export interface NewEntry {
  date: string;
  amountCents: number;
  categoryId: number;
  note: string;
  /**
   * Where the money came from (expense: a cash account or a card) or went (income: a cash
   * account). null = not tied to an account. On update, leaving it out keeps the current one.
   */
  accountId?: number | null;
}

export interface MonthTotals {
  incomeCents: number;
  spentCents: number;
  netCents: number;
}

export interface CategorySpend {
  categoryId: number;
  name: string;
  color: string;
  cents: number;
}

export type BudgetStatus = 'none' | 'ok' | 'warn' | 'over';

export interface BudgetRow {
  categoryId: number;
  name: string;
  color: string;
  archived: boolean;
  spentCents: number;
  limitCents: number | null;
  /** spent / limit, or null when no limit is set. */
  ratio: number | null;
  status: BudgetStatus;
}

/** Green below 80 %, amber 80–100 %, red above 100 %. */
export function budgetStatus(spentCents: number, limitCents: number | null): BudgetStatus {
  if (limitCents === null) return 'none';
  const ratio = spentCents / limitCents;
  if (ratio > 1) return 'over';
  if (ratio >= 0.8) return 'warn';
  return 'ok';
}

const SEED: Array<[string, Kind, string]> = [
  ['Groceries', 'expense', '#5DCAA5'],
  ['Rent', 'expense', '#7F77DD'],
  ['Utilities', 'expense', '#5AA9E6'],
  ['Transport', 'expense', '#EF9F27'],
  ['Eating out', 'expense', '#F09595'],
  ['Shopping', 'expense', '#C77DDB'],
  ['Health', 'expense', '#6FCF97'],
  ['Other', 'expense', '#9A9A9A'],
  ['Salary', 'income', '#5DCAA5'],
  ['Other income', 'income', '#5AA9E6'],
];

/** Give a new account the starter categories. */
function seedCategoriesForUser(db: Db, userId: number): void {
  const ins = db.prepare('INSERT INTO categories (user_id, name, kind, color) VALUES (?, ?, ?, ?)');
  for (const row of SEED) ins.run(userId, ...row);
}

interface CategoryRow {
  id: number;
  name: string;
  kind: Kind;
  color: string;
  archived: number;
}
const toCategory = (r: CategoryRow): Category => ({ ...r, archived: r.archived === 1 });

interface EntryRow {
  id: number;
  date: string;
  amount_cents: number;
  category_id: number;
  note: string;
  category_name: string;
  category_kind: Kind;
  category_color: string;
}
const toEntry = (r: EntryRow): Entry => ({
  id: r.id,
  date: r.date,
  amountCents: r.amount_cents,
  categoryId: r.category_id,
  note: r.note,
  categoryName: r.category_name,
  categoryKind: r.category_kind,
  categoryColor: r.category_color,
});

/**
 * Spending and income rows. Whose entry it is and what kind it is are read from the entry
 * itself (one rule everywhere); the category is joined only for its name and colour.
 */
const ENTRY_SELECT = `
  SELECT e.id, e.date, e.amount_cents, e.category_id, e.note,
         c.name AS category_name, e.kind AS category_kind, c.color AS category_color
  FROM entries e JOIN categories c ON c.id = e.category_id`;
/** Payments, moves, balance fixes and interest are never spending or income. */
const SPEND_OR_INCOME = "e.kind IN ('expense','income')";

export type CategoryResult =
  | { ok: true; id: number }
  | { ok: false; error: 'duplicate' | 'not_found' };

export type DeleteCategoryResult = 'ok' | 'not_found' | 'has_entries';

function isConstraint(err: unknown, kind: 'CHECK' | 'UNIQUE'): boolean {
  return (err as { code?: string }).code === `SQLITE_CONSTRAINT_${kind}`;
}

/**
 * Everything one person sees: their categories, entries, budgets and totals. Every query is
 * limited to `userId`, so one account can never read or change another's data. `userId` may be
 * a function (read per call) so the app can hand out one repo bound to "whoever is signed in".
 */
export function createRepo(db: Db, userId: number | (() => number)) {
  const uid = typeof userId === 'number' ? (): number => userId : userId;
  const ownCategory = 'SELECT id FROM categories WHERE user_id = ?';
  const ownCategoryKind = (id: number): Kind | undefined =>
    (db.prepare('SELECT kind FROM categories WHERE id = ? AND user_id = ?').get(id, uid()) as { kind: Kind } | undefined)?.kind;
  /**
   * Can this account take spending or income? null (no account) always can. Spending comes from
   * cash or a card; income only goes into cash. An archived account only if the entry already
   * had it (`keepId`), so old entries stay editable.
   */
  const accountTakes = (accountId: number | null, kind: Kind, keepId: number | null = null): boolean => {
    if (accountId === null) return true;
    const a = db.prepare('SELECT kind, archived FROM accounts WHERE id = ? AND user_id = ?')
      .get(accountId, uid()) as { kind: AccountKind; archived: number } | undefined;
    if (!a || (a.archived === 1 && accountId !== keepId)) return false;
    return isCash(a.kind) || (a.kind === 'card' && kind === 'expense');
  };
  return {
    ...moneyMethods(db, uid),
    // ---- categories ----
    listCategories(opts: { kind?: Kind; includeArchived?: boolean } = {}): Category[] {
      const where: string[] = ['user_id = ?'];
      const params: unknown[] = [uid()];
      if (opts.kind) {
        where.push('kind = ?');
        params.push(opts.kind);
      }
      if (!opts.includeArchived) where.push('archived = 0');
      const sql = `SELECT id, name, kind, color, archived FROM categories
        WHERE ${where.join(' AND ')}
        ORDER BY kind DESC, name COLLATE NOCASE`;
      return (db.prepare(sql).all(...params) as CategoryRow[]).map(toCategory);
    },

    getCategory(id: number): Category | undefined {
      const r = db
        .prepare('SELECT id, name, kind, color, archived FROM categories WHERE id = ? AND user_id = ?')
        .get(id, uid()) as CategoryRow | undefined;
      return r && toCategory(r);
    },

    createCategory(input: { name: string; kind: Kind; color: string }): CategoryResult {
      try {
        const info = db
          .prepare('INSERT INTO categories (user_id, name, kind, color) VALUES (?, ?, ?, ?)')
          .run(uid(), input.name, input.kind, input.color);
        return { ok: true, id: Number(info.lastInsertRowid) };
      } catch (err) {
        if (isConstraint(err, 'UNIQUE')) return { ok: false, error: 'duplicate' };
        throw err;
      }
    },

    updateCategory(id: number, input: { name?: string; color?: string }): CategoryResult {
      const cur = this.getCategory(id);
      if (!cur) return { ok: false, error: 'not_found' };
      try {
        db.prepare('UPDATE categories SET name = ?, color = ? WHERE id = ? AND user_id = ?').run(
          input.name ?? cur.name,
          input.color ?? cur.color,
          id,
          uid(),
        );
        return { ok: true, id };
      } catch (err) {
        if (isConstraint(err, 'UNIQUE')) return { ok: false, error: 'duplicate' };
        throw err;
      }
    },

    setArchived(id: number, archived: boolean): boolean {
      return db.prepare('UPDATE categories SET archived = ? WHERE id = ? AND user_id = ?')
        .run(archived ? 1 : 0, id, uid()).changes > 0;
    },

    /** Refuses when entries exist — archive instead. */
    deleteCategory(id: number): DeleteCategoryResult {
      if (!this.getCategory(id)) return 'not_found';
      const { n } = db
        .prepare('SELECT COUNT(*) AS n FROM entries WHERE category_id = ?')
        .get(id) as { n: number };
      if (n > 0) return 'has_entries';
      db.prepare('DELETE FROM categories WHERE id = ? AND user_id = ?').run(id, uid());
      return 'ok';
    },

    // ---- entries ----
    /**
     * Spending or income. Throws if the category or account isn't this person's, or the account
     * can't take it (routes check first; this is the backstop).
     */
    createEntry(e: NewEntry): number {
      return db.transaction(() => {
        const cat = ownCategoryKind(e.categoryId);
        const accountId = e.accountId ?? null;
        if (!cat || !accountTakes(accountId, cat)) throw new Error('category or account not found for this account');
        return Number(
          db.prepare(
            `INSERT INTO entries (user_id, kind, date, amount_cents, category_id, account_id, note)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(uid(), cat, e.date, e.amountCents, e.categoryId, accountId, e.note).lastInsertRowid,
        );
      })();
    },

    getEntry(id: number): Entry | undefined {
      const r = db.prepare(`${ENTRY_SELECT} WHERE e.id = ? AND e.user_id = ?`).get(id, uid()) as EntryRow | undefined;
      return r && toEntry(r);
    },

    /** Spending or income only; the kind follows the (new) category. False if not allowed. */
    updateEntry(id: number, e: NewEntry): boolean {
      return db.transaction(() => {
        const cur = db
          .prepare("SELECT account_id AS accountId FROM entries WHERE id = ? AND user_id = ? AND kind IN ('expense','income')")
          .get(id, uid()) as { accountId: number | null } | undefined;
        const cat = ownCategoryKind(e.categoryId);
        if (!cur || !cat) return false;
        const accountId = e.accountId === undefined ? cur.accountId : e.accountId;
        if (!accountTakes(accountId, cat, cur.accountId)) return false;
        return db.prepare(
          `UPDATE entries SET date = ?, amount_cents = ?, category_id = ?, kind = ?, account_id = ?, note = ?,
             updated_at = datetime('now')
           WHERE id = ? AND user_id = ?`,
        ).run(e.date, e.amountCents, e.categoryId, cat, accountId, e.note, id, uid()).changes > 0;
      })();
    },

    /** Any kind of entry (this is also Undo). */
    deleteEntry(id: number): boolean {
      return db.prepare('DELETE FROM entries WHERE id = ? AND user_id = ?').run(id, uid()).changes > 0;
    },

    /** Newest first. */
    listEntries(month: Month): Entry[] {
      return (
        db
          .prepare(`${ENTRY_SELECT} WHERE e.user_id = ? AND ${SPEND_OR_INCOME} AND e.date >= ? AND e.date < ? ORDER BY e.date DESC, e.id DESC`)
          .all(uid(), monthStart(month), monthEnd(month)) as EntryRow[]
      ).map(toEntry);
    },

    /** Inclusive month range, oldest first (for CSV export). */
    listEntriesBetween(from: Month, to: Month): Entry[] {
      return (
        db
          .prepare(`${ENTRY_SELECT} WHERE e.user_id = ? AND ${SPEND_OR_INCOME} AND e.date >= ? AND e.date < ? ORDER BY e.date, e.id`)
          .all(uid(), monthStart(from), monthEnd(to)) as EntryRow[]
      ).map(toEntry);
    },

    countEntriesBetween(from: Month, to: Month): number {
      const r = db
        .prepare(`SELECT COUNT(*) AS n FROM entries e WHERE e.user_id = ? AND ${SPEND_OR_INCOME} AND e.date >= ? AND e.date < ?`)
        .get(uid(), monthStart(from), monthEnd(to)) as { n: number };
      return r.n;
    },

    // ---- totals ----
    monthTotals(month: Month): MonthTotals {
      const rows = db
        .prepare(
          `SELECT e.kind AS kind, COALESCE(SUM(e.amount_cents), 0) AS cents FROM entries e
           WHERE e.user_id = ? AND ${SPEND_OR_INCOME} AND e.date >= ? AND e.date < ? GROUP BY e.kind`,
        )
        .all(uid(), monthStart(month), monthEnd(month)) as Array<{ kind: Kind; cents: number }>;
      const incomeCents = rows.find((r) => r.kind === 'income')?.cents ?? 0;
      const spentCents = rows.find((r) => r.kind === 'expense')?.cents ?? 0;
      return { incomeCents, spentCents, netCents: incomeCents - spentCents };
    },

    /** Biggest first. Only categories with spending. */
    spendingByCategory(month: Month): CategorySpend[] {
      return db
        .prepare(
          `SELECT c.id AS categoryId, c.name, c.color, SUM(e.amount_cents) AS cents
           FROM entries e JOIN categories c ON c.id = e.category_id
           WHERE e.user_id = ? AND e.kind = 'expense' AND e.date >= ? AND e.date < ?
           GROUP BY c.id ORDER BY cents DESC, c.name COLLATE NOCASE`,
        )
        .all(uid(), monthStart(month), monthEnd(month)) as CategorySpend[];
    },

    /** Spending per month for the `n` months ending at `endMonth`; zero months included. */
    spendingSeries(endMonth: Month, n = 12): Array<{ month: Month; cents: number }> {
      const months = lastMonths(endMonth, n);
      const first = months[0] as Month;
      const rows = db
        .prepare(
          `SELECT substr(e.date, 1, 7) AS month, SUM(e.amount_cents) AS cents FROM entries e
           WHERE e.user_id = ? AND e.kind = 'expense' AND e.date >= ? AND e.date < ?
           GROUP BY month`,
        )
        .all(uid(), monthStart(first), monthEnd(endMonth)) as Array<{ month: Month; cents: number }>;
      const byMonth = new Map(rows.map((r) => [r.month, r.cents]));
      return months.map((month) => ({ month, cents: byMonth.get(month) ?? 0 }));
    },

    // ---- budgets ----
    setBudget(categoryId: number, month: Month, limitCents: number): void {
      db.prepare(
        `INSERT INTO budgets (category_id, month, limit_cents)
         SELECT id, ?, ? FROM categories WHERE id = ? AND user_id = ?
         ON CONFLICT (category_id, month) DO UPDATE SET limit_cents = excluded.limit_cents`,
      ).run(month, limitCents, categoryId, uid());
    },

    clearBudget(categoryId: number, month: Month): void {
      db.prepare(`DELETE FROM budgets WHERE category_id = ? AND month = ? AND category_id IN (${ownCategory})`)
        .run(categoryId, month, uid());
    },

    /** Expense categories for the month; archived ones only if they have spending or a limit. */
    budgetProgress(month: Month): BudgetRow[] {
      const rows = db
        .prepare(
          `SELECT c.id AS categoryId, c.name, c.color, c.archived,
             COALESCE((SELECT SUM(e.amount_cents) FROM entries e
                       WHERE e.category_id = c.id AND e.date >= ? AND e.date < ?), 0) AS spentCents,
             (SELECT b.limit_cents FROM budgets b
              WHERE b.category_id = c.id AND b.month = ?) AS limitCents
           FROM categories c WHERE c.user_id = ? AND c.kind = 'expense'
           ORDER BY c.name COLLATE NOCASE`,
        )
        .all(monthStart(month), monthEnd(month), month, uid()) as Array<{
        categoryId: number;
        name: string;
        color: string;
        archived: number;
        spentCents: number;
        limitCents: number | null;
      }>;
      return rows
        .filter((r) => r.archived === 0 || r.spentCents > 0 || r.limitCents !== null)
        .map((r) => ({
          ...r,
          archived: r.archived === 1,
          ratio: r.limitCents === null ? null : r.spentCents / r.limitCents,
          status: budgetStatus(r.spentCents, r.limitCents),
        }));
    },

    /** Copy last month's limits into `month` where none exist yet. Returns rows added. */
    copyBudgetsFromPrevious(month: Month): number {
      return db
        .prepare(
          `INSERT OR IGNORE INTO budgets (category_id, month, limit_cents)
           SELECT b.category_id, ?, b.limit_cents
           FROM budgets b JOIN categories c ON c.id = b.category_id
           WHERE b.month = ? AND c.user_id = ? AND c.kind = 'expense' AND c.archived = 0`,
        )
        .run(month, prevMonth(month), uid()).changes;
    },
  };
}

// ---------- money: accounts, payments, moves, interest, goals ----------

export const ACCOUNT_KINDS = ['checking', 'savings', 'investment', 'card', 'loan'] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];
/** Money you have, in a bank. */
export const isCash = (k: AccountKind): boolean => k === 'checking' || k === 'savings';
/** What the Savings tab shows: savings accounts and investments. */
export const isSaving = (k: AccountKind): boolean => k === 'savings' || k === 'investment';
/** Everything you own: checking, savings, investments. */
export const isAsset = (k: AccountKind): boolean => isCash(k) || k === 'investment';
/** Money you owe. */
export const isDebt = (k: AccountKind): boolean => k === 'card' || k === 'loan';
/** Kinds that carry a yearly rate: APR on cards and loans, APY on savings. */
export const hasRate = (k: AccountKind): boolean => isDebt(k) || k === 'savings';

export interface MoneyAccount {
  id: number;
  name: string;
  kind: AccountKind;
  color: string;
  archived: boolean;
  openingCents: number;
  /** Card/loan: APR. Savings: APY. Others: 0. */
  aprBp: number;
  planCents: number | null;
  minCents: number | null;
  dueDay: number | null;
  /** Cash: what's in it. Investment: what it's worth. Card/loan: what's owed. */
  balanceCents: number;
  /** Cards and loans only. */
  plan: DebtPlan | null;
}

export interface NewAccount {
  name: string;
  kind: AccountKind;
  /** Cash: what's in it now. Investment: what it's worth now. Card/loan: what's owed now. */
  openingCents: number;
  /** Card/loan: APR. Savings: APY. Ignored for the rest. */
  aprBp?: number;
  planCents?: number | null;
  minCents?: number | null;
  dueDay?: number | null;
  color?: string;
}

export type AccountPatch = Partial<Omit<NewAccount, 'kind'>>;

export type AccountResult =
  | { ok: true; id: number }
  | { ok: false; error: 'duplicate' | 'not_found' | 'invalid' };

export type DeleteAccountResult = 'ok' | 'not_found' | 'has_entries';

export type MoveError =
  | 'not_found' // an account isn't this person's (or is archived)
  | 'wrong_kind' // e.g. paying from a card, moving money into a loan
  | 'same_account'
  | 'more_than_owed'
  | 'more_than_balance' // taking out more than an account holds
  | 'before_last_fix' // a value update dated before a later one on the same account
  | 'no_change'
  | 'duplicate' // card interest already entered for that month
  | 'invalid';
export type MoveResult = { ok: true; id: number } | { ok: false; error: MoveError };

export interface Move {
  fromId: number;
  toId: number;
  amountCents: number;
  date: string;
  note?: string;
}

export type ActivityKind = 'expense' | 'income' | 'payment' | 'transfer' | 'adjust' | 'interest' | 'deposit' | 'withdrawal';

export interface Activity {
  id: number;
  kind: ActivityKind;
  date: string;
  amountCents: number;
  note: string;
  categoryName: string | null;
  categoryColor: string | null;
  accountId: number | null;
  accountName: string | null;
  toAccountId: number | null;
  toAccountName: string | null;
}

export interface SavingsAccount extends MoneyAccount {
  /** Interest added so far this calendar year. */
  interestThisYearCents: number;
  /** Sum of the value updates / balance fixes entered: an investment's gain (or loss) since it was added. */
  changedCents: number;
  /** Added minus taken out this month. */
  addedThisMonthCents: number;
}

export interface SavingsOverview {
  /** Open savings and investment accounts. */
  accounts: SavingsAccount[];
  /** Hidden (archived) ones. */
  hidden: SavingsAccount[];
  /** Over the open accounts. */
  totalCents: number;
  interestThisYearCents: number;
  addedThisMonthCents: number;
}

export interface TodaySummary extends Allowance {
  spentTodayCents: number;
  earnedTodayCents: number;
  paidTodayCents: number;
  spentThisMonthCents: number;
}

export type GoalKind = 'payoff' | 'save';

export interface NewGoal {
  kind: GoalKind;
  accountId: number;
  name?: string;
  /** Save goals only. */
  targetCents?: number | null;
  /** 'YYYY-MM', or null for no date. */
  byMonth?: Month | null;
}

export interface Goal {
  id: number;
  kind: GoalKind;
  name: string;
  accountId: number;
  accountName: string;
  accountColor: string;
  targetCents: number | null;
  byMonth: Month | null;
  startCents: number;
  /** Payoff: still owed. Save: saved so far. */
  currentCents: number;
  progress: GoalProgress;
  /** Payoff goals: when the debt clears at the planned payment. */
  plan: DebtPlan | null;
}

export type GoalResult = { ok: true; id: number } | { ok: false; error: 'not_found' | 'wrong_kind' | 'nothing_owed' | 'invalid' };

/** Payments, moves and statement interest follow the entry form's limit. */
const amountOk = (c: number): boolean => Number.isInteger(c) && c > 0 && c <= MAX_CENTS;

/** Later than any real date: "every entry". */
const ALL_DATES = '9999-99-99';

/**
 * How entries move an account (alias `a`), counting entries dated before the bound date.
 * Cash: income in, spending/payments/moves out, moves in. Savings/investments also take money
 * added from outside (deposit) and taken out (withdrawal); savings earn interest. Debt: spending
 * on a card and interest add to what's owed, payments take it off. Balance fixes carry their own sign.
 */
const BALANCE_SQL = `a.opening_cents + COALESCE((
  SELECT SUM(CASE
    WHEN e.account_id = a.id AND e.kind IN ('income','adjust','interest','deposit') THEN e.amount_cents
    WHEN e.account_id = a.id AND e.kind = 'withdrawal' THEN -e.amount_cents
    WHEN e.account_id = a.id AND e.kind = 'expense' THEN CASE WHEN a.kind = 'card' THEN e.amount_cents ELSE -e.amount_cents END
    WHEN e.account_id = a.id AND e.kind IN ('payment','transfer') THEN -e.amount_cents
    WHEN e.to_account_id = a.id AND e.kind = 'transfer' THEN e.amount_cents
    WHEN e.to_account_id = a.id AND e.kind = 'payment' THEN -e.amount_cents
    ELSE 0 END)
  FROM entries e WHERE (e.account_id = a.id OR e.to_account_id = a.id) AND e.date < ?), 0)`;

interface AccountRow {
  id: number;
  name: string;
  kind: AccountKind;
  color: string;
  archived: number;
  opening_cents: number;
  apr_bp: number;
  plan_cents: number | null;
  min_cents: number | null;
  due_day: number | null;
  balance: number;
}


const sumOf = (row: unknown): number => (row as { n: number | null }).n ?? 0;

/** The money half of a person's repo. Every query is limited to `uid()`. */
function moneyMethods(db: Db, uid: () => number) {
  /** Balance counts entries dated before `before` (default: all of them). */
  const accountRow = (id: number, before: string = ALL_DATES): AccountRow | undefined =>
    db.prepare(
      `SELECT a.id, a.name, a.kind, a.color, a.archived, a.opening_cents, a.apr_bp, a.plan_cents,
              a.min_cents, a.due_day, ${BALANCE_SQL} AS balance
       FROM accounts a WHERE a.id = ? AND a.user_id = ?`,
    ).get(before, id, uid()) as AccountRow | undefined;

  /** This person's open account (balance as of the end of `asOf`), or undefined. */
  const openAccount = (id: number, asOf: string): AccountRow | undefined => {
    const a = accountRow(id, nextDay(asOf));
    return a && a.archived === 0 ? a : undefined;
  };

  const toAccount = (r: AccountRow, thisMonth: Month): MoneyAccount => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    color: r.color,
    archived: r.archived === 1,
    openingCents: r.opening_cents,
    aprBp: r.apr_bp,
    planCents: r.plan_cents,
    minCents: r.min_cents,
    dueDay: r.due_day,
    balanceCents: r.balance,
    plan: isDebt(r.kind) ? debtPlan(r.balance, r.apr_bp, r.plan_cents, r.min_cents, thisMonth) : null,
  });

  const insertMove = (kind: ActivityKind, accountId: number, toId: number | null, cents: number, date: string, note: string): number =>
    Number(
      db.prepare(
        `INSERT INTO entries (user_id, kind, date, amount_cents, account_id, to_account_id, note)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(uid(), kind, date, cents, accountId, toId, note).lastInsertRowid,
    );

  /** The lowest balance the account reaches from the end of `date` on (every later entry date included). */
  const lowestFrom = (accountId: number, date: string): number => {
    const later = (db.prepare(
      `SELECT DISTINCT date FROM entries WHERE user_id = ? AND (account_id = ? OR to_account_id = ?) AND date > ?`,
    ).all(uid(), accountId, accountId, date) as Array<{ date: string }>).map((r) => r.date);
    return Math.min(...[date, ...later].map((d) => accountRow(accountId, nextDay(d))?.balance ?? 0));
  };

  /**
   * A change dated before interest already added to a savings account: take that interest back
   * out and add it again on the new balances (at the account's current APY). Run inside the
   * change's transaction.
   */
  const redoInterest = (accountId: number, date: string, today: string): void => {
    const a = db.prepare('SELECT kind FROM accounts WHERE id = ? AND user_id = ?')
      .get(accountId, uid()) as { kind: AccountKind } | undefined;
    if (a?.kind !== 'savings') return;
    const first = (db.prepare(
      "SELECT MIN(date) AS d FROM entries WHERE user_id = ? AND account_id = ? AND kind = 'interest' AND date > ?",
    ).get(uid(), accountId, date) as { d: string | null }).d;
    if (!first) return;
    db.prepare("DELETE FROM entries WHERE user_id = ? AND account_id = ? AND kind = 'interest' AND date >= ?")
      .run(uid(), accountId, first);
    // Months before the first one removed were never due (or are unaffected): start again there.
    const before = prevMonth(first.slice(0, 7));
    const from = date.slice(0, 7) > before ? date.slice(0, 7) : before;
    db.prepare('UPDATE accounts SET interest_through = ? WHERE id = ? AND user_id = ?').run(from, accountId, uid());
    self.accrueInterest(today);
  };

  /** Thrown inside a transaction to roll it back. */
  class Refused extends Error {
    constructor(readonly code: MoveError) { super(code); }
  }

  const self = {
    /**
     * Adds any interest that's due, on the 1st of each month since it was last added:
     * - loans with an APR (archived too) grow by balance × APR / 12;
     * - savings with an APY (archived too) earn (1 + APY)^(1/12) − 1 of their balance, so a
     *   full year compounds to exactly the APY.
     * The balance used is the one at the start of that 1st. Safe to call any number of times;
     * months are never added twice and never back-filled after a rate change.
     * Cards are left alone: one paid in full by its due date is charged nothing, so card
     * interest is entered from the statement (recordCardInterest). Returns how many were added.
     */
    accrueInterest(today: string): number {
      const thisMonth = today.slice(0, 7);
      return db.transaction(() => {
        const due = db.prepare(
          `SELECT id, kind, apr_bp AS aprBp, interest_through AS through FROM accounts
           WHERE user_id = ? AND kind IN ('loan','savings') AND interest_through < ?`,
        ).all(uid(), thisMonth) as Array<{ id: number; kind: 'loan' | 'savings'; aprBp: number; through: Month }>;
        let added = 0;
        for (const d of due) {
          // Archived ones too: hiding an account doesn't stop it from growing.
          if (d.aprBp > 0) {
            const rate = d.kind === 'loan' ? monthlyInterest : savingsInterest;
            for (let m = nextMonth(d.through); m <= thisMonth; m = nextMonth(m)) {
              const cents = rate(accountRow(d.id, monthStart(m))?.balance ?? 0, d.aprBp);
              if (cents > 0) {
                added += db.prepare(
                  `INSERT OR IGNORE INTO entries (user_id, kind, date, amount_cents, account_id, note)
                   VALUES (?, 'interest', ?, ?, ?, '')`,
                ).run(uid(), monthStart(m), cents, d.id).changes;
              }
            }
          }
          db.prepare('UPDATE accounts SET interest_through = ? WHERE id = ? AND user_id = ?').run(thisMonth, d.id, uid());
        }
        return added;
      })();
    },

    /**
     * Checking, savings and investments first, then cards and loans, with balances as of the end of today
     * (entries dated later count once their day comes). Adds any interest that's due first.
     */
    listAccounts(today: string, opts: { includeArchived?: boolean } = {}): MoneyAccount[] {
      self.accrueInterest(today);
      const rows = db.prepare(
        `SELECT a.id, a.name, a.kind, a.color, a.archived, a.opening_cents, a.apr_bp, a.plan_cents,
                a.min_cents, a.due_day, ${BALANCE_SQL} AS balance
         FROM accounts a WHERE a.user_id = ? AND (? OR a.archived = 0)
         ORDER BY CASE a.kind WHEN 'checking' THEN 0 WHEN 'savings' THEN 1 WHEN 'investment' THEN 2
                              WHEN 'card' THEN 3 ELSE 4 END,
                  a.name COLLATE NOCASE`,
      ).all(nextDay(today), uid(), opts.includeArchived ? 1 : 0) as AccountRow[];
      return rows.map((r) => toAccount(r, today.slice(0, 7)));
    },

    getAccount(id: number, today: string): MoneyAccount | undefined {
      self.accrueInterest(today);
      const r = accountRow(id, nextDay(today));
      return r && toAccount(r, today.slice(0, 7));
    },

    createAccount(input: NewAccount, today: string): AccountResult {
      const debt = isDebt(input.kind);
      try {
        const info = db.prepare(
          `INSERT INTO accounts (user_id, name, kind, opening_cents, apr_bp, plan_cents, min_cents, due_day, color, interest_through)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          uid(), input.name, input.kind, input.openingCents,
          hasRate(input.kind) ? (input.aprBp ?? 0) : 0,
          debt ? (input.planCents ?? null) : null,
          debt ? (input.minCents ?? null) : null,
          debt ? (input.dueDay ?? null) : null,
          input.color ?? '#7F77DD',
          today.slice(0, 7),
        );
        return { ok: true, id: Number(info.lastInsertRowid) };
      } catch (err) {
        if (isConstraint(err, 'UNIQUE')) return { ok: false, error: 'duplicate' };
        if (isConstraint(err, 'CHECK')) return { ok: false, error: 'invalid' };
        throw err;
      }
    },

    /**
     * Leave a field out to keep it; null clears an optional one. The kind can't change.
     * Call accrueInterest (getAccount does) before changing a rate, so months already due are
     * added at the old rate.
     */
    updateAccount(id: number, patch: AccountPatch): AccountResult {
      const cur = accountRow(id);
      if (!cur) return { ok: false, error: 'not_found' };
      const pick = <T>(v: T | undefined, keep: T): T => (v === undefined ? keep : v);
      try {
        db.prepare(
          `UPDATE accounts SET name = ?, opening_cents = ?, apr_bp = ?, plan_cents = ?, min_cents = ?,
             due_day = ?, color = ? WHERE id = ? AND user_id = ?`,
        ).run(
          pick(patch.name, cur.name),
          pick(patch.openingCents, cur.opening_cents),
          pick(patch.aprBp, cur.apr_bp),
          pick(patch.planCents, cur.plan_cents),
          pick(patch.minCents, cur.min_cents),
          pick(patch.dueDay, cur.due_day),
          pick(patch.color, cur.color),
          id,
          uid(),
        );
        return { ok: true, id };
      } catch (err) {
        if (isConstraint(err, 'UNIQUE')) return { ok: false, error: 'duplicate' };
        if (isConstraint(err, 'CHECK')) return { ok: false, error: 'invalid' };
        throw err;
      }
    },

    setAccountArchived(id: number, archived: boolean): boolean {
      return db.prepare('UPDATE accounts SET archived = ? WHERE id = ? AND user_id = ?')
        .run(archived ? 1 : 0, id, uid()).changes > 0;
    },

    /** Refuses when entries use it — archive instead. Its goals go with it. */
    deleteAccount(id: number): DeleteAccountResult {
      return db.transaction((): DeleteAccountResult => {
        if (!accountRow(id)) return 'not_found';
        const used = sumOf(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE account_id = ? OR to_account_id = ?').get(id, id));
        if (used > 0) return 'has_entries';
        db.prepare('DELETE FROM accounts WHERE id = ? AND user_id = ?').run(id, uid());
        return 'ok';
      })();
    },

    /** Pay a card or loan from checking or savings. Can't pay more than is owed. */
    recordPayment(m: Move, today: string): MoveResult {
      self.accrueInterest(today);
      return db.transaction((): MoveResult => {
        if (!amountOk(m.amountCents)) return { ok: false, error: 'invalid' };
        // What's owed as of the payment (or today, if it's dated earlier).
        const asOf = m.date > today ? m.date : today;
        const from = openAccount(m.fromId, asOf);
        const to = openAccount(m.toId, asOf);
        if (!from || !to) return { ok: false, error: 'not_found' };
        if (!isCash(from.kind) || !isDebt(to.kind)) return { ok: false, error: 'wrong_kind' };
        if (m.amountCents > to.balance) return { ok: false, error: 'more_than_owed' };
        return { ok: true, id: insertMove('payment', from.id, to.id, m.amountCents, m.date, m.note ?? '') };
      })();
    },

    /** Interest from a card statement (once per card per month). Loans get theirs automatically. */
    recordCardInterest(input: { accountId: number; amountCents: number; date: string; note?: string }): MoveResult {
      return db.transaction((): MoveResult => {
        if (!amountOk(input.amountCents)) return { ok: false, error: 'invalid' };
        const a = openAccount(input.accountId, input.date);
        if (!a) return { ok: false, error: 'not_found' };
        if (a.kind !== 'card') return { ok: false, error: 'wrong_kind' };
        try {
          return { ok: true, id: insertMove('interest', a.id, null, input.amountCents, input.date, input.note ?? '') };
        } catch (err) {
          if (isConstraint(err, 'UNIQUE')) return { ok: false, error: 'duplicate' };
          throw err;
        }
      })();
    },

    /** Move money between checking, savings and investments. */
    recordTransfer(m: Move): MoveResult {
      return db.transaction((): MoveResult => {
        if (!amountOk(m.amountCents)) return { ok: false, error: 'invalid' };
        if (m.fromId === m.toId) return { ok: false, error: 'same_account' };
        const from = openAccount(m.fromId, m.date);
        const to = openAccount(m.toId, m.date);
        if (!from || !to) return { ok: false, error: 'not_found' };
        if (!isAsset(from.kind) || !isAsset(to.kind)) return { ok: false, error: 'wrong_kind' };
        return { ok: true, id: insertMove('transfer', from.id, to.id, m.amountCents, m.date, m.note ?? '') };
      })();
    },

    /**
     * "Fix a balance": records the difference between what the app shows and the real number
     * (from the bank or the statement). Not spending or income. Debts can't go below zero.
     */
    setBalance(input: { accountId: number; balanceCents: number; date: string; note?: string }, today: string): MoveResult {
      self.accrueInterest(today);
      return db.transaction((): MoveResult => {
        // The difference is measured on that day: later-dated entries still count when they come.
        const a = openAccount(input.accountId, input.date);
        if (!a) return { ok: false, error: 'not_found' };
        if (!Number.isInteger(input.balanceCents) || Math.abs(input.balanceCents) > 100_000_000_000) {
          return { ok: false, error: 'invalid' };
        }
        if ((isDebt(a.kind) || a.kind === 'investment') && input.balanceCents < 0) return { ok: false, error: 'invalid' };
        // On savings and investments a fix is "worth X on that day": one dated before a later fix
        // would be measured without it, and the two differences would add up.
        if (isSaving(a.kind)) {
          const last = db.prepare("SELECT MAX(date) AS d FROM entries WHERE user_id = ? AND account_id = ? AND kind = 'adjust'")
            .get(uid(), a.id) as { d: string | null };
          if (last.d && input.date < last.d) return { ok: false, error: 'before_last_fix' };
        }
        const diff = input.balanceCents - a.balance;
        if (diff === 0) return { ok: false, error: 'no_change' };
        if (Math.abs(diff) > 100_000_000_000) return { ok: false, error: 'invalid' };
        const id = insertMove('adjust', a.id, null, diff, input.date, input.note ?? '');
        redoInterest(a.id, input.date, today);
        return { ok: true, id };
      })();
    },

    /**
     * Money put into a savings or investment account from outside the app's accounts (a paycheck
     * split, cash). Not spending or income. Adds any interest that's due first.
     */
    recordDeposit(input: { accountId: number; amountCents: number; date: string; note?: string }, today: string): MoveResult {
      self.accrueInterest(today);
      return db.transaction((): MoveResult => {
        if (!amountOk(input.amountCents)) return { ok: false, error: 'invalid' };
        const a = openAccount(input.accountId, input.date);
        if (!a) return { ok: false, error: 'not_found' };
        if (!isSaving(a.kind)) return { ok: false, error: 'wrong_kind' };
        const id = insertMove('deposit', a.id, null, input.amountCents, input.date, input.note ?? '');
        redoInterest(a.id, input.date, today);
        return { ok: true, id };
      })();
    },

    /**
     * Money taken out of a savings or investment account. Refused if the account would go below
     * zero on that day or on any later one (withdrawals already entered for later dates count).
     */
    recordWithdrawal(input: { accountId: number; amountCents: number; date: string; note?: string }, today: string): MoveResult {
      self.accrueInterest(today);
      try {
        return db.transaction((): MoveResult => {
          if (!amountOk(input.amountCents)) return { ok: false, error: 'invalid' };
          const asOf = input.date > today ? input.date : today;
          const a = openAccount(input.accountId, asOf);
          if (!a) return { ok: false, error: 'not_found' };
          if (!isSaving(a.kind)) return { ok: false, error: 'wrong_kind' };
          const id = insertMove('withdrawal', a.id, null, input.amountCents, input.date, input.note ?? '');
          redoInterest(a.id, input.date, today);
          if (lowestFrom(a.id, input.date) < 0) throw new Refused('more_than_balance');
          return { ok: true, id };
        })();
      } catch (err) {
        if (err instanceof Refused) return { ok: false, error: err.code };
        throw err;
      }
    },

    /** The latest entries on one account (newest first), up to `limit`. */
    listAccountActivity(accountId: number, limit = 20): Activity[] {
      return db.prepare(
        `SELECT e.id, e.kind, e.date, e.amount_cents AS amountCents, e.note,
                c.name AS categoryName, c.color AS categoryColor,
                e.account_id AS accountId, a.name AS accountName,
                e.to_account_id AS toAccountId, t.name AS toAccountName
         FROM entries e
         LEFT JOIN categories c ON c.id = e.category_id
         LEFT JOIN accounts a ON a.id = e.account_id
         LEFT JOIN accounts t ON t.id = e.to_account_id
         WHERE e.user_id = ? AND (e.account_id = ? OR e.to_account_id = ?)
         ORDER BY e.date DESC, e.id DESC
         LIMIT ?`,
      ).all(uid(), accountId, accountId, limit) as Activity[];
    },

    /**
     * Everything the Savings tab shows: savings and investment accounts (balances as of the end
     * of today), totals over the open ones, and per account the interest earned this year and
     * the value changes entered (an investment's gain or loss since it was added).
     */
    savingsOverview(today: string): SavingsOverview {
      const year = today.slice(0, 4);
      const month = today.slice(0, 7);
      const all = self.listAccounts(today, { includeArchived: true }).filter((a) => isSaving(a.kind));
      const perAccount = new Map(
        (db.prepare(
          `SELECT account_id AS id,
                  SUM(CASE WHEN kind = 'interest' AND date >= ? AND date < ? THEN amount_cents ELSE 0 END) AS interest,
                  SUM(CASE WHEN kind = 'adjust' AND date < ? THEN amount_cents ELSE 0 END) AS changed,
                  SUM(CASE WHEN date >= ? AND date < ? AND kind = 'deposit' THEN amount_cents
                           WHEN date >= ? AND date < ? AND kind = 'withdrawal' THEN -amount_cents ELSE 0 END) AS added
           FROM entries WHERE user_id = ? AND account_id IS NOT NULL GROUP BY account_id`,
        ).all(`${year}-01-01`, nextDay(today), nextDay(today), monthStart(month), nextDay(today),
          monthStart(month), nextDay(today), uid()) as Array<{ id: number; interest: number; changed: number; added: number }>)
          .map((r) => [r.id, r]),
      );
      const accounts = all.map((a) => {
        const r = perAccount.get(a.id);
        return { ...a, interestThisYearCents: r?.interest ?? 0, changedCents: r?.changed ?? 0, addedThisMonthCents: r?.added ?? 0 };
      });
      const open = accounts.filter((a) => !a.archived);
      const total = (f: (a: SavingsAccount) => number): number => open.reduce((n, a) => n + f(a), 0);
      return {
        accounts: open,
        hidden: accounts.filter((a) => a.archived),
        totalCents: total((a) => a.balanceCents),
        interestThisYearCents: total((a) => a.interestThisYearCents),
        addedThisMonthCents: total((a) => a.addedThisMonthCents),
      };
    },

    /** Everything logged on one day, newest first (spending, income, payments, moves, fixes, interest). */
    listDay(date: string): Activity[] {
      return db.prepare(
        `SELECT e.id, e.kind, e.date, e.amount_cents AS amountCents, e.note,
                c.name AS categoryName, c.color AS categoryColor,
                e.account_id AS accountId, a.name AS accountName,
                e.to_account_id AS toAccountId, t.name AS toAccountName
         FROM entries e
         LEFT JOIN categories c ON c.id = e.category_id
         LEFT JOIN accounts a ON a.id = e.account_id
         LEFT JOIN accounts t ON t.id = e.to_account_id
         WHERE e.user_id = ? AND e.date = ?
         ORDER BY e.id DESC`,
      ).all(uid(), date) as Activity[];
    },

    /** Today's line: spent, earned and paid today, and the daily allowance. */
    todaySummary(today: string): TodaySummary {
      const month = today.slice(0, 7);
      const sum = (kind: ActivityKind, from: string, to: string): number =>
        sumOf(db.prepare('SELECT SUM(amount_cents) AS n FROM entries WHERE user_id = ? AND kind = ? AND date >= ? AND date < ?')
          .get(uid(), kind, from, to));
      const tomorrow = nextDay(today);
      const spentBefore = sum('expense', monthStart(month), today);
      const spentToday = sum('expense', today, tomorrow);
      const monthBudget = sumOf(db.prepare(
        `SELECT SUM(b.limit_cents) AS n FROM budgets b JOIN categories c ON c.id = b.category_id
         WHERE c.user_id = ? AND c.kind = 'expense' AND b.month = ?`,
      ).get(uid(), month));
      return {
        spentTodayCents: spentToday,
        earnedTodayCents: sum('income', today, tomorrow),
        paidTodayCents: sum('payment', today, tomorrow),
        spentThisMonthCents: spentBefore + spentToday,
        ...dailyAllowance(monthBudget, spentBefore, spentToday, today),
      };
    },

    // ---- goals ----
    /** Payoff: a card or loan with something owed. Save: a checking, savings or investment account and a target. */
    createGoal(g: NewGoal, today: string): GoalResult {
      self.accrueInterest(today);
      return db.transaction((): GoalResult => {
        const a = openAccount(g.accountId, today);
        if (!a) return { ok: false, error: 'not_found' };
        if (g.kind === 'payoff' ? !isDebt(a.kind) : !isAsset(a.kind)) return { ok: false, error: 'wrong_kind' };
        if (g.kind === 'payoff' && a.balance <= 0) return { ok: false, error: 'nothing_owed' };
        if (g.byMonth != null && !isMonth(g.byMonth)) return { ok: false, error: 'invalid' };
        try {
          const info = db.prepare(
            `INSERT INTO goals (user_id, kind, account_id, name, target_cents, by_month, start_cents)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(uid(), g.kind, a.id, g.name ?? '', g.kind === 'save' ? (g.targetCents ?? null) : null, g.byMonth ?? null, a.balance);
          return { ok: true, id: Number(info.lastInsertRowid) };
        } catch (err) {
          if (isConstraint(err, 'CHECK')) return { ok: false, error: 'invalid' };
          throw err;
        }
      })();
    },

    /** Leave a field out to keep it. */
    updateGoal(id: number, patch: { name?: string; targetCents?: number; byMonth?: Month | null }): GoalResult {
      const cur = db.prepare('SELECT kind, name, target_cents AS target, by_month AS byMonth FROM goals WHERE id = ? AND user_id = ?')
        .get(id, uid()) as { kind: GoalKind; name: string; target: number | null; byMonth: Month | null } | undefined;
      if (!cur) return { ok: false, error: 'not_found' };
      if (patch.byMonth != null && !isMonth(patch.byMonth)) return { ok: false, error: 'invalid' };
      try {
        db.prepare('UPDATE goals SET name = ?, target_cents = ?, by_month = ? WHERE id = ? AND user_id = ?').run(
          patch.name ?? cur.name,
          cur.kind === 'save' ? (patch.targetCents ?? cur.target) : null,
          patch.byMonth === undefined ? cur.byMonth : patch.byMonth,
          id,
          uid(),
        );
        return { ok: true, id };
      } catch (err) {
        if (isConstraint(err, 'CHECK')) return { ok: false, error: 'invalid' };
        throw err;
      }
    },

    deleteGoal(id: number): boolean {
      return db.prepare('DELETE FROM goals WHERE id = ? AND user_id = ?').run(id, uid()).changes > 0;
    },

    /** With progress worked out. Adds any interest that's due first. */
    listGoals(today: string): Goal[] {
      const thisMonth = today.slice(0, 7);
      const accounts = new Map(self.listAccounts(today, { includeArchived: true }).map((a) => [a.id, a]));
      const rows = db.prepare(
        `SELECT id, kind, name, account_id AS accountId, target_cents AS targetCents, by_month AS byMonth,
                start_cents AS startCents, substr(created_at, 1, 7) AS startMonth
         FROM goals WHERE user_id = ? ORDER BY id`,
      ).all(uid()) as Array<{
        id: number; kind: GoalKind; name: string; accountId: number; targetCents: number | null;
        byMonth: Month | null; startCents: number; startMonth: Month;
      }>;
      return rows.flatMap((r) => {
        const a = accounts.get(r.accountId);
        if (!a) return [];
        const progress = r.kind === 'payoff'
          ? payoffProgress(r.startCents, a.balanceCents, a.aprBp, a.plan?.paymentCents ?? null, r.byMonth, thisMonth)
          : saveProgress(r.targetCents ?? 0, a.balanceCents, r.byMonth, r.startMonth, thisMonth);
        return [{
          id: r.id,
          kind: r.kind,
          name: r.name,
          accountId: a.id,
          accountName: a.name,
          accountColor: a.color,
          targetCents: r.targetCents,
          byMonth: r.byMonth,
          startCents: r.startCents,
          currentCents: a.balanceCents,
          progress,
          plan: r.kind === 'payoff' ? a.plan : null,
        }];
      });
    },
  };
  return self;
}


export type Repo = ReturnType<typeof createRepo>;

// ---------- accounts and sessions (not scoped to one person) ----------

export interface User {
  id: number;
  username: string;
  displayName: string;
  passwordHash: string;
  /** Signed in with a temporary password: must choose their own before using the app. */
  mustChangePassword: boolean;
  /** Their own currency and time zone; null = the server's default. */
  currency: string | null;
  timeZone: string | null;
}

interface UserRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  must_change_password: number;
  currency: string | null;
  time_zone: string | null;
}
const toUser = (r: UserRow): User => ({
  id: r.id,
  username: r.username,
  displayName: r.display_name,
  passwordHash: r.password_hash,
  mustChangePassword: r.must_change_password === 1,
  currency: r.currency,
  timeZone: r.time_zone,
});

export type CreateUserResult =
  | { ok: true; id: number; adoptedExisting: boolean }
  | { ok: false; error: 'duplicate' };

export function createAuthRepo(db: Db) {
  const destroyUserSessions = (userId: number): number =>
    db.prepare("DELETE FROM sessions WHERE json_extract(data, '$.userId') = ?").run(userId).changes;
  return {
    // ---- users ----
    /**
     * Data saved before accounts existed has no owner; the first account created takes it over.
     * Every other new account starts with the default categories.
     */
    createUser(input: {
      username: string;
      displayName: string;
      passwordHash: string;
      /** A temporary password: they choose their own at first sign-in. */
      mustChangePassword?: boolean;
    }): CreateUserResult {
      try {
        return db.transaction((): CreateUserResult => {
          const id = Number(
            db.prepare(
              'INSERT INTO users (username, display_name, password_hash, must_change_password) VALUES (?, ?, ?, ?)',
            ).run(input.username, input.displayName, input.passwordHash, input.mustChangePassword ? 1 : 0)
              .lastInsertRowid,
          );
          const adopted = db.prepare('UPDATE categories SET user_id = ? WHERE user_id IS NULL').run(id).changes;
          db.prepare('UPDATE entries SET user_id = ? WHERE user_id IS NULL').run(id);
          if (adopted === 0) seedCategoriesForUser(db, id);
          return { ok: true, id, adoptedExisting: adopted > 0 };
        })();
      } catch (err) {
        if (isConstraint(err, 'UNIQUE')) return { ok: false, error: 'duplicate' };
        throw err;
      }
    },

    getUser(id: number): User | undefined {
      const r = db.prepare(
        'SELECT id, username, display_name, password_hash, must_change_password, currency, time_zone FROM users WHERE id = ?',
      ).get(id) as UserRow | undefined;
      return r && toUser(r);
    },

    getUserByUsername(username: string): User | undefined {
      const r = db.prepare(
        'SELECT id, username, display_name, password_hash, must_change_password, currency, time_zone FROM users WHERE username = ?',
      ).get(username) as UserRow | undefined;
      return r && toUser(r);
    },

    listUsers(): Array<{ username: string; displayName: string; entries: number; mustChangePassword: boolean }> {
      const rows = db.prepare(
        `SELECT u.username, u.display_name AS displayName, u.must_change_password AS mustChange,
           (SELECT COUNT(*) FROM entries e WHERE e.user_id = u.id) AS entries
         FROM users u ORDER BY u.username`,
      ).all() as Array<{ username: string; displayName: string; entries: number; mustChange: number }>;
      return rows.map(({ mustChange, ...r }) => ({ ...r, mustChangePassword: mustChange === 1 }));
    },

    countUsers(): number {
      return (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
    },

    /**
     * New password; signs that person out everywhere. `temporary`: set on the server for
     * someone else, so they must choose their own at the next sign-in.
     */
    /** Their currency and time zone (validated by the caller). Amounts are not converted. */
    setPreferences(userId: number, prefs: { currency: string; timeZone: string }): boolean {
      return db.prepare('UPDATE users SET currency = ?, time_zone = ? WHERE id = ?')
        .run(prefs.currency, prefs.timeZone, userId).changes > 0;
    },

    setPasswordHash(userId: number, hash: string, opts: { temporary?: boolean } = {}): boolean {
      return db.transaction(() => {
        const ok = db.prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?')
          .run(hash, opts.temporary ? 1 : 0, userId).changes > 0;
        destroyUserSessions(userId);
        return ok;
      })();
    },

    /**
     * Someone replacing their own password. Only goes through if the password is still the one
     * they started from (an admin reset or removal in the meantime wins). Clears the temporary
     * flag and signs them out everywhere. False: nothing changed.
     */
    changeOwnPassword(userId: number, oldHash: string, newHash: string): boolean {
      return db.transaction(() => {
        const ok = db.prepare(
          'UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ? AND password_hash = ?',
        ).run(newHash, userId, oldHash).changes > 0;
        if (ok) destroyUserSessions(userId);
        return ok;
      })();
    },

    /** Removes the account and all of its data (entries, money accounts, goals, budgets, categories, sessions). */
    deleteUser(userId: number): boolean {
      return db.transaction(() => {
        db.prepare('DELETE FROM entries WHERE user_id = ?').run(userId);
        destroyUserSessions(userId);
        return db.prepare('DELETE FROM users WHERE id = ?').run(userId).changes > 0; // the rest cascades
      })();
    },

    destroyUserSessions,

    // ---- sessions (express-session store) ----
    getSession(sid: string, nowMs: number): string | undefined {
      const r = db
        .prepare('SELECT data FROM sessions WHERE sid = ? AND expires > ?')
        .get(sid, nowMs) as { data: string } | undefined;
      return r?.data;
    },

    setSession(sid: string, data: string, expiresMs: number): void {
      db.prepare(
        `INSERT INTO sessions (sid, data, expires) VALUES (?, ?, ?)
         ON CONFLICT (sid) DO UPDATE SET data = excluded.data, expires = excluded.expires`,
      ).run(sid, data, expiresMs);
    },

    touchSession(sid: string, expiresMs: number): void {
      db.prepare('UPDATE sessions SET expires = ? WHERE sid = ?').run(expiresMs, sid);
    },

    destroySession(sid: string): void {
      db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
    },

    pruneSessions(nowMs: number): number {
      return db.prepare('DELETE FROM sessions WHERE expires <= ?').run(nowMs).changes;
    },

    clearSessions(): number {
      return db.prepare('DELETE FROM sessions').run().changes;
    },
  };
}

export type AuthRepo = ReturnType<typeof createAuthRepo>;
