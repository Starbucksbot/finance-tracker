/**
 * Small pieces every part of the data layer shares: entry kinds, the SQL fragments that decide
 * what counts as spending and how entries move an account, constraint checks and cleanup
 * helpers. No queries of their own except the two helpers at the bottom.
 */
import type { Db } from './index.js';
import { MAX_CENTS } from '../money.js';

/** Reads the signed-in person's id (per call: the app binds it per request). */
export type Uid = () => number;

export type Kind = 'expense' | 'income';
/** What a spending/income entry is: a refund is money back on a purchase (an expense category). */
export type EntryKind = Kind | 'refund';

/** Payments, moves, balance fixes and interest are never spending or income. */
export const SPEND_OR_INCOME = "e.kind IN ('expense','income')";
/** What the person logs with a category: spending, income and refunds (the Entries list). */
export const LOGGED = "e.kind IN ('expense','income','refund')";
/** Spending less refunds, per row (sum it): a refund takes money off its category's spending. */
export const NET_SPENT = "CASE WHEN e.kind = 'refund' THEN -e.amount_cents ELSE e.amount_cents END";

/** Payments, moves and statement interest follow the entry form's limit. */
export const amountOk = (c: number): boolean => Number.isInteger(c) && c > 0 && c <= MAX_CENTS;

/** Later than any real date: "every entry". */
export const ALL_DATES = '9999-99-99';

/**
 * How entries move an account (alias `a`), counting entries dated before the bound date.
 * Cash: income and refunds in, spending/payments/moves out, moves in. Savings/investments also
 * take money added from outside (deposit) and taken out (withdrawal); savings earn interest.
 * Debt: spending on a card and interest add to what's owed, payments and refunds take it off.
 * Balance fixes carry their own sign. (MOVE_SQL is one entry's effect on account `a`.)
 */
export const MOVE_SQL = `CASE
    WHEN e.account_id = a.id AND e.kind IN ('income','adjust','interest','deposit') THEN e.amount_cents
    WHEN e.account_id = a.id AND e.kind = 'withdrawal' THEN -e.amount_cents
    WHEN e.account_id = a.id AND e.kind = 'expense' THEN CASE WHEN a.kind = 'card' THEN e.amount_cents ELSE -e.amount_cents END
    WHEN e.account_id = a.id AND e.kind = 'refund' THEN CASE WHEN a.kind = 'card' THEN -e.amount_cents ELSE e.amount_cents END
    WHEN e.account_id = a.id AND e.kind IN ('payment','transfer') THEN -e.amount_cents
    WHEN e.to_account_id = a.id AND e.kind = 'transfer' THEN e.amount_cents
    WHEN e.to_account_id = a.id AND e.kind = 'payment' THEN -e.amount_cents
    ELSE 0 END`;
export const BALANCE_SQL = `a.opening_cents + COALESCE((
  SELECT SUM(${MOVE_SQL})
  FROM entries e WHERE (e.account_id = a.id OR e.to_account_id = a.id) AND e.date < ?), 0)`;

export const sumOf = (row: unknown): number => (row as { n: number | null }).n ?? 0;

export function isConstraint(err: unknown, kind: 'CHECK' | 'UNIQUE'): boolean {
  return (err as { code?: string }).code === `SQLITE_CONSTRAINT_${kind}`;
}

/** The kind of one of this person's categories, or undefined if it isn't theirs. */
export const ownCategoryKind = (db: Db, userId: number, id: number): Kind | undefined =>
  (db.prepare('SELECT kind FROM categories WHERE id = ? AND user_id = ?').get(id, userId) as { kind: Kind } | undefined)?.kind;

/**
 * Forget the badges (and their push dedupe rows) one goal or category earned, when it is
 * deleted. Ids are reused by SQLite (no AUTOINCREMENT), and badges are never revoked otherwise:
 * without this, a new goal that got a deleted goal's id could never earn its milestones.
 * `prefix` is e.g. 'goal-12-' or 'under-budget-3-5-' (GLOB, so 'goal-1-' never matches goal 12).
 */
export function forgetBadges(db: Db, userId: number, prefix: string): void {
  db.prepare("DELETE FROM badges WHERE user_id = ? AND code GLOB ? || '*'").run(userId, prefix);
  db.prepare("DELETE FROM notify_log WHERE user_id = ? AND key GLOB 'badge:' || ? || '*'").run(userId, prefix);
}
