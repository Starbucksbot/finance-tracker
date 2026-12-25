/**
 * Money accounts (migrations 5 and 7): checking, savings, investments, cards and loans; payments,
 * deposits and withdrawals, balance fixes, interest, and goals. Balances are never stored:
 * opening + entries (BALANCE_SQL in common.ts).
 */
import type { Db } from './index.js';
import { isDate, isMonth, monthEnd, monthStart, nextDay, nextMonth, prevMonth, type Month } from '../months.js';
import { daysInMonth } from '../recurring.js';
import {
  averageDailyBalance,
  debtPlan,
  monthlyInterest,
  savingsInterest,
  payoffProgress,
  saveProgress,
  type DebtPlan,
  type GoalProgress,
} from '../plan.js';
import { ALL_DATES, BALANCE_SQL, MOVE_SQL, amountOk, forgetBadges, isConstraint, sumOf, type Uid } from './common.js';
import type { UndoEntry } from './entries.js';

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
  /** 'YYYY-MM-DD' it was added to the app (UTC): due dates before it are not missed payments. */
  addedOn: string;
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
  | 'more_than_owed'
  | 'more_than_balance' // taking out more than an account holds
  | 'before_last_fix' // a value update dated before a later one on the same account
  | 'no_change'
  | 'duplicate' // card interest already entered for that month
  | 'invalid';
export type MoveResult = { ok: true; id: number } | { ok: false; error: MoveError };

/** A payment to a card or loan (`toId`). */
export interface Move {
  /** A checking or savings account; null = paid from outside the app's accounts. */
  fromId: number | null;
  toId: number;
  amountCents: number;
  date: string;
  note?: string;
}

export type ActivityKind = 'expense' | 'income' | 'refund' | 'payment' | 'transfer' | 'adjust' | 'interest' | 'deposit' | 'withdrawal';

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
  /** The repeating rule that posted it, or null. */
  recurringId: number | null;
}

/** Money added to or taken out of a savings or investment account (editable, deletable with Undo). */
export interface SavingsMove {
  id: number;
  kind: 'deposit' | 'withdrawal';
  accountId: number;
  date: string;
  amountCents: number;
  note: string;
  recurringId: number | null;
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

export interface DebtAccount extends MoneyAccount {
  /** Interest added (loans) or entered from statements (cards) so far this calendar year. */
  interestThisYearCents: number;
  /** Payments made to it this month. */
  paidThisMonthCents: number;
  /** Dates of its payments from the start of last month to today, oldest first (for dueState). */
  paymentDates: string[];
  /** 0–1: how much of what was owed when it was added is paid off now; null when nothing was owed then. */
  paidOffPct: number | null;
}

export interface DebtsOverview {
  /** Open cards and loans. */
  accounts: DebtAccount[];
  /** Hidden (archived) ones. */
  hidden: DebtAccount[];
  /** Owed on the open ones. */
  owedCents: number;
}

/** A payment to a card or loan, or interest entered from a card statement (deletable). */
export interface DebtEntry {
  id: number;
  kind: 'payment' | 'interest';
  date: string;
  amountCents: number;
  note: string;
  /** The card or loan. */
  debtId: number;
  debtName: string;
  /** A payment's checking/savings account; null when paid from outside the app (and for interest). */
  fromId: number | null;
  fromName: string | null;
}

/** A payment to a card or loan (Bills calendar). */
export interface DebtPayment {
  id: number;
  date: string;
  amountCents: number;
  note: string;
  accountId: number;
  accountName: string;
  accountColor: string;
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
  /** 'YYYY-MM-DD' the account was added (UTC). */
  added_on: string;
  balance: number;
}

/**
 * What one request knows beyond who is signed in (app.ts keeps it in the request's
 * AsyncLocalStorage store and hangs a getter on the repo's `uid` function as `scope`, so
 * createRepo needs no new argument). Outside a request (the notifier, tools, tests) there is none.
 */
export interface RequestScope {
  /**
   * Page views (GET/HEAD) only: results already read in this request, filled after any catch-up
   * writes (interest) they depend on. null on every write request, so a write never sees a
   * remembered balance.
   */
  reads: Map<string, unknown> | null;
  /** Badges were brought up to date during this request (habits.ts badgesBeforeCelebrating). */
  badgesChecked: boolean;
}
export type ScopedUid = Uid & { scope?: () => RequestScope | undefined };
/** The current request's scope, if `uid` carries one and a request is running. */
export const requestScope = (uid: Uid): RequestScope | undefined => (uid as ScopedUid).scope?.();

/**
 * Money methods of a person's repo. Every query is limited to `uid()`.
 *
 * Interest is added lazily: every method that reads a balance or changes one calls
 * accrueInterest(today) first, so the getters (listAccounts, getAccount and what builds on them)
 * can insert interest rows. That stays on purpose instead of moving to one catch-up step at
 * request start: accrueInterest is idempotent and per month, a back-dated change already redoes
 * the months after it (redoInterest), and callers outside a request (the notifier, tests) pass
 * their own `today` and expect balances as of that day. Adding it at the start of every request
 * would fix each month's interest earlier than it is fixed today, so a back-dated change that
 * doesn't go through redoInterest (an entry tied to a savings account) would give other numbers.
 */
export function moneyMethods(db: Db, uid: Uid) {
  /** Balance counts entries dated before `before` (default: all of them). */
  const accountRow = (id: number, before: string = ALL_DATES): AccountRow | undefined =>
    db.prepare(
      `SELECT a.id, a.name, a.kind, a.color, a.archived, a.opening_cents, a.apr_bp, a.plan_cents,
              a.min_cents, a.due_day, substr(a.created_at, 1, 10) AS added_on, ${BALANCE_SQL} AS balance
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
    addedOn: r.added_on,
    balanceCents: r.balance,
    plan: isDebt(r.kind) ? debtPlan(r.balance, r.apr_bp, r.plan_cents, r.min_cents, thisMonth) : null,
  });

  const insertMove = (kind: ActivityKind, accountId: number | null, toId: number | null, cents: number, date: string, note: string): number =>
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
   * The yearly rate in force for interest added on the 1st of `month`: the account's rate
   * history (account_rates), or its earliest known rate for a month before that, or `fallback`
   * (the rate it has now) when no history is kept.
   */
  const rateIn = (accountId: number, month: Month, fallback: number): number => {
    const at = db.prepare(
      `SELECT r.apr_bp FROM account_rates r JOIN accounts a ON a.id = r.account_id AND a.user_id = ?
       WHERE r.account_id = ? AND r.from_month <= ? ORDER BY r.from_month DESC LIMIT 1`,
    ).pluck().get(uid(), accountId, month) as number | undefined;
    if (at !== undefined) return at;
    const first = db.prepare(
      `SELECT r.apr_bp FROM account_rates r JOIN accounts a ON a.id = r.account_id AND a.user_id = ?
       WHERE r.account_id = ? ORDER BY r.from_month LIMIT 1`,
    ).pluck().get(uid(), accountId) as number | undefined;
    return first ?? fallback;
  };

  /** The first month of the account's rate history (the month it was made), or null. */
  const firstRateMonth = (accountId: number): Month | null =>
    (db.prepare(
      `SELECT MIN(r.from_month) FROM account_rates r JOIN accounts a ON a.id = r.account_id AND a.user_id = ?
       WHERE r.account_id = ?`,
    ).pluck().get(uid(), accountId) as Month | null) ?? null;

  /** The average daily balance of an account over `month` (what a month of savings interest is paid on). */
  const averageBalance = (accountId: number, month: Month): number => {
    const start = accountRow(accountId, monthStart(month))?.balance ?? 0;
    const changes = db.prepare(
      `SELECT CAST(substr(e.date, 9, 2) AS INTEGER) AS day, SUM(${MOVE_SQL}) AS cents
       FROM entries e JOIN accounts a ON a.id = ? AND a.user_id = ?
       WHERE (e.account_id = a.id OR e.to_account_id = a.id) AND e.date >= ? AND e.date < ?
       GROUP BY e.date`,
    ).all(accountId, uid(), monthStart(month), monthEnd(month)) as Array<{ day: number; cents: number }>;
    return averageDailyBalance(start, changes, daysInMonth(month));
  };

  /**
   * A change dated `date` on a savings account or a loan changes the interest added on every 1st
   * after the end of its month (savings: that month's average balance; loans: the balance owed
   * on the 1st). If any of those were already worked out, take them back out and work them out
   * again (each at the rate in force that month), including months that got nothing before.
   * Never before the month the account was made. Run inside the change's transaction.
   */
  const redoInterest = (accountId: number, date: string, today: string): void => {
    const a = db.prepare('SELECT kind, interest_through AS through FROM accounts WHERE id = ? AND user_id = ?')
      .get(accountId, uid()) as { kind: AccountKind; through: Month } | undefined;
    if (a?.kind !== 'savings' && a?.kind !== 'loan') return;
    const floor = firstRateMonth(accountId) ?? a.through;
    const changed = date.slice(0, 7);
    const from = changed > floor ? changed : floor;
    if (from >= a.through) return; // nothing after it has been added yet
    db.prepare("DELETE FROM entries WHERE user_id = ? AND account_id = ? AND kind = 'interest' AND date > ?")
      .run(uid(), accountId, monthStart(from));
    db.prepare('UPDATE accounts SET interest_through = ? WHERE id = ? AND user_id = ?').run(from, accountId, uid());
    self.accrueInterest(today);
  };

  /** Thrown inside a transaction to roll it back. */
  class Refused extends Error {
    constructor(readonly code: MoveError) { super(code); }
  }

  const self = {
    /**
     * Adds any interest that's due, on the 1st of each month since it was last added, at the
     * rate in force for that month (the rate history; a new rate counts from the next 1st):
     * - loans with an APR (archived too) grow by balance × APR / 12, on the balance at the start
     *   of that 1st;
     * - savings with an APY (archived too) earn (1 + APY)^(1/12) − 1 of the month before's
     *   average daily balance, so a full year compounds to exactly the APY and money added on
     *   the 31st earns one day, not a month.
     * Safe to call any number of times; months are never added twice.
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
          for (let m = nextMonth(d.through); m <= thisMonth; m = nextMonth(m)) {
            const bp = rateIn(d.id, m, d.aprBp);
            if (bp > 0) {
              const cents = d.kind === 'loan'
                ? monthlyInterest(accountRow(d.id, monthStart(m))?.balance ?? 0, bp)
                : savingsInterest(averageBalance(d.id, prevMonth(m)), bp);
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
      const read = (includeArchived: boolean): AccountRow[] => db.prepare(
        `SELECT a.id, a.name, a.kind, a.color, a.archived, a.opening_cents, a.apr_bp, a.plan_cents,
                a.min_cents, a.due_day, substr(a.created_at, 1, 10) AS added_on, ${BALANCE_SQL} AS balance
         FROM accounts a WHERE a.user_id = ? AND (? OR a.archived = 0)
         ORDER BY CASE a.kind WHEN 'checking' THEN 0 WHEN 'savings' THEN 1 WHEN 'investment' THEN 2
                              WHEN 'card' THEN 3 ELSE 4 END,
                  a.name COLLATE NOCASE`,
      ).all(nextDay(today), uid(), includeArchived ? 1 : 0) as AccountRow[];
      // A page view reads the balances several times (savings, cards & loans, goals…): sum the
      // history once per request. Filled only after accrueInterest above, never on a write
      // request or inside a transaction. Every row is kept (archived too) and the open ones are
      // picked out of the same ordered list, so both listings are what the query gives.
      const reads = db.inTransaction ? null : (requestScope(uid)?.reads ?? null);
      let rows: AccountRow[];
      if (reads) {
        const key = `accounts:${uid()}:${today}`;
        let all = reads.get(key) as AccountRow[] | undefined;
        if (!all) {
          all = read(true);
          reads.set(key, all);
        }
        rows = opts.includeArchived ? all : all.filter((r) => r.archived === 0);
      } else {
        rows = read(opts.includeArchived ?? false);
      }
      // fresh objects every call: a caller changing one can't change what the next one reads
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
        const id = Number(info.lastInsertRowid);
        db.prepare('INSERT INTO account_rates (account_id, from_month, apr_bp) VALUES (?, ?, ?)')
          .run(id, today.slice(0, 7), hasRate(input.kind) ? (input.aprBp ?? 0) : 0);
        return { ok: true, id };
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
        return db.transaction((): AccountResult => {
          const apr = pick(patch.aprBp, cur.apr_bp);
          if (apr !== cur.apr_bp && hasRate(cur.kind) && Number.isInteger(apr) && apr >= 0 && apr <= 10_000) {
            // The new rate counts from the next 1st that hasn't been worked out yet; the months
            // before keep the old one, even when interest is redone after a back-dated change.
            const through = db.prepare('SELECT interest_through FROM accounts WHERE id = ? AND user_id = ?').pluck().get(id, uid()) as Month;
            if (firstRateMonth(id) === null) {
              db.prepare('INSERT INTO account_rates (account_id, from_month, apr_bp) VALUES (?, ?, ?)').run(id, through, cur.apr_bp);
            }
            db.prepare(
              `INSERT INTO account_rates (account_id, from_month, apr_bp) VALUES (?, ?, ?)
               ON CONFLICT (account_id, from_month) DO UPDATE SET apr_bp = excluded.apr_bp`,
            ).run(id, nextMonth(through), apr);
          }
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
        })();
      } catch (err) {
        if (isConstraint(err, 'UNIQUE')) return { ok: false, error: 'duplicate' };
        if (isConstraint(err, 'CHECK')) return { ok: false, error: 'invalid' };
        throw err;
      }
    },

    /**
     * Hide or show an account. Hiding pauses the repeating deposits into it (a hidden account
     * takes no new money), so they show as paused instead of being skipped; showing it again
     * doesn't resume them (the person does, on Repeating).
     */
    setAccountArchived(id: number, archived: boolean): boolean {
      return db.transaction((): boolean => {
        const ok = db.prepare('UPDATE accounts SET archived = ? WHERE id = ? AND user_id = ?')
          .run(archived ? 1 : 0, id, uid()).changes > 0;
        if (ok && archived) {
          db.prepare("UPDATE recurring SET paused = 1 WHERE user_id = ? AND account_id = ? AND kind = 'deposit'").run(uid(), id);
        }
        return ok;
      })();
    },

    /** Running repeating deposits into this account (archiving it pauses them). */
    activeDepositRules(id: number): number {
      return db.prepare("SELECT COUNT(*) FROM recurring WHERE user_id = ? AND account_id = ? AND kind = 'deposit' AND paused = 0")
        .pluck().get(uid(), id) as number;
    },

    /** Refuses when entries use it — archive instead. Its goals go with it. */
    deleteAccount(id: number): DeleteAccountResult {
      return db.transaction((): DeleteAccountResult => {
        if (!accountRow(id)) return 'not_found';
        const used = sumOf(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE account_id = ? OR to_account_id = ?').get(id, id));
        if (used > 0) return 'has_entries';
        // its goals go with it (ON DELETE CASCADE): forget their milestones too
        const goalIds = db.prepare('SELECT id FROM goals WHERE account_id = ? AND user_id = ?').pluck().all(id, uid()) as number[];
        db.prepare('DELETE FROM accounts WHERE id = ? AND user_id = ?').run(id, uid());
        for (const g of goalIds) forgetBadges(db, uid(), `goal-${g}-`);
        return 'ok';
      })();
    },

    /**
     * Pay a card or loan: from one of this person's checking or savings accounts (`fromId`), or
     * from outside the app's accounts (`fromId` null: "I paid it"). Not spending: what was bought
     * on the card already was. Can't pay more than is owed (as of the payment, or today if it's
     * dated earlier). From savings, refused when the account would go below zero on that day or
     * any later one. Interest after it (the loan's, the savings') is worked out again.
     */
    recordPayment(m: Move, today: string): MoveResult {
      if (!amountOk(m.amountCents) || !isDate(m.date) || (m.note ?? '').length > 200) return { ok: false, error: 'invalid' };
      self.accrueInterest(today);
      try {
        return db.transaction((): MoveResult => {
          const asOf = m.date > today ? m.date : today;
          const to = openAccount(m.toId, asOf);
          const from = m.fromId === null ? null : openAccount(m.fromId, asOf);
          if (!to || from === undefined) return { ok: false, error: 'not_found' };
          if (!isDebt(to.kind) || (from && !isCash(from.kind))) return { ok: false, error: 'wrong_kind' };
          if (m.amountCents > to.balance) return { ok: false, error: 'more_than_owed' };
          const before = from?.kind === 'savings' ? lowestFrom(from.id, m.date) : 0;
          const id = insertMove('payment', from?.id ?? null, to.id, m.amountCents, m.date, m.note ?? '');
          redoInterest(to.id, m.date, today);
          if (from) redoInterest(from.id, m.date, today);
          if (from?.kind === 'savings' && lowestFrom(from.id, m.date) < Math.min(0, before)) throw new Refused('more_than_balance');
          return { ok: true, id };
        })();
      } catch (err) {
        if (err instanceof Refused) return { ok: false, error: err.code };
        throw err;
      }
    },

    /** Interest from a card statement (once per card per month). Loans get theirs automatically. */
    recordCardInterest(input: { accountId: number; amountCents: number; date: string; note?: string }): MoveResult {
      if (!amountOk(input.amountCents) || !isDate(input.date) || (input.note ?? '').length > 200) return { ok: false, error: 'invalid' };
      return db.transaction((): MoveResult => {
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

    /** A payment to one of this person's cards or loans, or interest entered from a card statement. */
    getDebtEntry(id: number): DebtEntry | undefined {
      return db.prepare(
        `SELECT e.id, e.kind, e.date, e.amount_cents AS amountCents, e.note, d.id AS debtId, d.name AS debtName,
                CASE WHEN e.kind = 'payment' THEN e.account_id END AS fromId, f.name AS fromName
         FROM entries e
         JOIN accounts d ON d.id = CASE WHEN e.kind = 'payment' THEN e.to_account_id ELSE e.account_id END AND d.user_id = e.user_id
         LEFT JOIN accounts f ON f.id = e.account_id AND e.kind = 'payment' AND f.user_id = e.user_id
         WHERE e.id = ? AND e.user_id = ? AND d.kind IN ('card','loan')
           AND (e.kind = 'payment' OR (e.kind = 'interest' AND d.kind = 'card'))`,
      ).get(id, uid()) as DebtEntry | undefined;
    },

    /**
     * Delete a payment or a card's statement interest (a mistake). Interest after it (the loan's,
     * the savings account it came from) is worked out again. False if it isn't one of those.
     */
    deleteDebtEntry(id: number, today: string): boolean {
      self.accrueInterest(today);
      return db.transaction((): boolean => {
        const e = self.getDebtEntry(id);
        if (!e) return false;
        db.prepare('DELETE FROM entries WHERE id = ? AND user_id = ?').run(id, uid());
        redoInterest(e.debtId, e.date, today);
        if (e.fromId !== null) redoInterest(e.fromId, e.date, today);
        return true;
      })();
    },

    /** Payments to this person's cards and loans dated `from` to `to` (Bills calendar). */
    debtPaymentsBetween(from: string, to: string): DebtPayment[] {
      return db.prepare(
        `SELECT e.id, e.date, e.amount_cents AS amountCents, e.note, d.id AS accountId, d.name AS accountName, d.color AS accountColor
         FROM entries e JOIN accounts d ON d.id = e.to_account_id AND d.user_id = e.user_id
         WHERE e.user_id = ? AND e.kind = 'payment' AND e.date >= ? AND e.date <= ?
         ORDER BY e.date, e.id`,
      ).all(uid(), from, to) as DebtPayment[];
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

    /** One of this person's deposits or withdrawals (money added to / taken out of savings or investments). */
    getMove(id: number): SavingsMove | undefined {
      return db.prepare(
        `SELECT e.id, e.kind, e.account_id AS accountId, e.date, e.amount_cents AS amountCents, e.note, e.recurring_id AS recurringId
         FROM entries e JOIN accounts a ON a.id = e.account_id AND a.user_id = e.user_id
         WHERE e.id = ? AND e.user_id = ? AND e.kind IN ('deposit','withdrawal') AND a.kind IN ('savings','investment')`,
      ).get(id, uid()) as SavingsMove | undefined;
    },

    /**
     * Correct a deposit or withdrawal (amount, date, note). Refused when the account would go
     * below zero on any day from the earlier of the two dates on (more_than_balance), unless it
     * already did before the change and doesn't go lower. Interest after it is worked out again.
     */
    updateMove(id: number, input: { amountCents: number; date: string; note: string }, today: string): MoveResult {
      if (!amountOk(input.amountCents) || !isDate(input.date) || input.note.length > 200) return { ok: false, error: 'invalid' };
      self.accrueInterest(today);
      try {
        return db.transaction((): MoveResult => {
          const m = self.getMove(id);
          if (!m) return { ok: false, error: 'not_found' };
          const from = input.date < m.date ? input.date : m.date;
          const before = lowestFrom(m.accountId, from);
          db.prepare(
            `UPDATE entries SET amount_cents = ?, date = ?, note = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?`,
          ).run(input.amountCents, input.date, input.note, id, uid());
          redoInterest(m.accountId, from, today);
          if (lowestFrom(m.accountId, from) < Math.min(0, before)) throw new Refused('more_than_balance');
          return { ok: true, id };
        })();
      } catch (err) {
        if (err instanceof Refused) return { ok: false, error: err.code };
        throw err;
      }
    },

    /**
     * Delete a deposit or withdrawal and return it for Undo. Refused (more_than_balance) when
     * later withdrawals need the money a deposit put in. Interest after it is worked out again.
     */
    deleteMoveForUndo(id: number, today: string): { ok: true; entry: UndoEntry } | { ok: false; error: MoveError } {
      self.accrueInterest(today);
      try {
        return db.transaction(() => {
          const m = self.getMove(id);
          if (!m) return { ok: false as const, error: 'not_found' as const };
          const before = lowestFrom(m.accountId, m.date);
          db.prepare('DELETE FROM entries WHERE id = ? AND user_id = ?').run(id, uid());
          redoInterest(m.accountId, m.date, today);
          if (lowestFrom(m.accountId, m.date) < Math.min(0, before)) throw new Refused('more_than_balance');
          return {
            ok: true as const,
            entry: {
              id: m.id, kind: m.kind, date: m.date, amountCents: m.amountCents, categoryId: null,
              accountId: m.accountId, note: m.note, recurringId: m.recurringId,
            } satisfies UndoEntry,
          };
        })();
      } catch (err) {
        if (err instanceof Refused) return { ok: false, error: err.code };
        throw err;
      }
    },

    /**
     * Undo a deleted deposit or withdrawal (see restoreEntry for the one-time `nonce`): back
     * under its old id when free, on its account if that's still this person's savings or
     * investment account. False when it can't be (a withdrawal the account can no longer cover).
     */
    restoreMove(e: UndoEntry, nonce: string, today: string): boolean {
      if (e.kind !== 'deposit' && e.kind !== 'withdrawal') return false;
      if (!Number.isInteger(e.id) || e.id <= 0 || !isDate(e.date) || !amountOk(e.amountCents) || e.note.length > 200) return false;
      if (e.accountId === null || e.categoryId !== null || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return false;
      const accountId = e.accountId;
      self.accrueInterest(today);
      try {
        return db.transaction((): boolean => {
          const a = accountRow(accountId);
          if (!a || !isSaving(a.kind)) return false;
          if (db.prepare('INSERT OR IGNORE INTO notify_log (user_id, key) VALUES (?, ?)').run(uid(), `undo:${nonce}`).changes === 0) {
            return false;
          }
          const ruleId = e.recurringId !== null
            && db.prepare('SELECT 1 FROM recurring WHERE id = ? AND user_id = ?').get(e.recurringId, uid())
            ? e.recurringId : null;
          const free = db.prepare('SELECT 1 FROM entries WHERE id = ?').get(e.id) === undefined;
          const before = lowestFrom(accountId, e.date);
          db.prepare(
            `INSERT INTO entries (id, user_id, kind, date, amount_cents, account_id, note, recurring_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(free ? e.id : null, uid(), e.kind, e.date, e.amountCents, accountId, e.note, ruleId);
          redoInterest(accountId, e.date, today);
          if (lowestFrom(accountId, e.date) < Math.min(0, before)) throw new Refused('more_than_balance');
          return true;
        })();
      } catch (err) {
        if (err instanceof Refused) return false;
        throw err;
      }
    },

    /** The latest entries on one account (newest first), up to `limit`. */
    listAccountActivity(accountId: number, limit = 20): Activity[] {
      return db.prepare(
        `SELECT e.id, e.kind, e.date, e.amount_cents AS amountCents, e.note,
                c.name AS categoryName, c.color AS categoryColor,
                e.account_id AS accountId, a.name AS accountName,
                e.to_account_id AS toAccountId, t.name AS toAccountName, e.recurring_id AS recurringId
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

    /**
     * Everything the "Cards & loans" part of the Money tab shows: cards and loans (what's owed as
     * of the end of today), the total owed on the open ones, and per account how much of what was
     * owed when it was added has been paid off, the interest added this year and what was paid
     * this month. Adds any loan interest that's due first.
     */
    debtsOverview(today: string): DebtsOverview {
      const year = today.slice(0, 4);
      const month = today.slice(0, 7);
      const all = self.listAccounts(today, { includeArchived: true }).filter((a) => isDebt(a.kind));
      const per = new Map(
        (db.prepare(
          `SELECT d.id,
                  SUM(CASE WHEN e.kind = 'interest' AND e.account_id = d.id AND e.date >= ? AND e.date < ? THEN e.amount_cents ELSE 0 END) AS interest,
                  SUM(CASE WHEN e.kind = 'payment' AND e.to_account_id = d.id AND e.date >= ? AND e.date < ? THEN e.amount_cents ELSE 0 END) AS paid
           FROM accounts d JOIN entries e ON (e.account_id = d.id OR e.to_account_id = d.id) AND e.user_id = d.user_id
                AND e.date >= ? AND e.date < ?
           WHERE d.user_id = ? AND d.kind IN ('card','loan') GROUP BY d.id`,
          // only this year's entries are joined: both windows above (this year, this month) sit inside it
        ).all(`${year}-01-01`, nextDay(today), monthStart(month), nextDay(today), `${year}-01-01`, nextDay(today), uid()) as Array<{ id: number; interest: number; paid: number }>)
          .map((r) => [r.id, r]),
      );
      const dates = new Map<number, string[]>();
      for (const p of self.debtPaymentsBetween(monthStart(prevMonth(month)), today)) {
        dates.set(p.accountId, [...(dates.get(p.accountId) ?? []), p.date]);
      }
      const accounts = all.map((a): DebtAccount => {
        const r = per.get(a.id);
        const owed = Math.max(0, a.balanceCents);
        return {
          ...a,
          interestThisYearCents: r?.interest ?? 0,
          paidThisMonthCents: r?.paid ?? 0,
          paymentDates: dates.get(a.id) ?? [],
          paidOffPct: a.openingCents > 0 ? Math.min(1, Math.max(0, (a.openingCents - owed) / a.openingCents)) : null,
        };
      });
      const open = accounts.filter((a) => !a.archived);
      return {
        accounts: open,
        hidden: accounts.filter((a) => a.archived),
        owedCents: open.reduce((n, a) => n + Math.max(0, a.balanceCents), 0),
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
      return db.transaction((): boolean => {
        if (db.prepare('DELETE FROM goals WHERE id = ? AND user_id = ?').run(id, uid()).changes === 0) return false;
        forgetBadges(db, uid(), `goal-${id}-`);
        return true;
      })();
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
