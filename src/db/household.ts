/** Shared household goals (not scoped to one person): every method takes the viewer's id. */
import type { Db } from './index.js';
import { isMonth, nextDay } from '../months.js';
import { BALANCE_SQL, isConstraint } from './common.js';

/** A shared goal as one person sees it. Never another member's account, balance or entries. */
export interface SharedGoal {
  id: number;
  name: string;
  targetCents: number;
  byMonth: string | null;
  /**
   * Sum of every member's linked account (savings/investment), as numbers (relabel-only), in
   * `currency`. 0 unless `totalShown` is 'exact'.
   */
  totalCents: number;
  /** total ÷ target, 0–1 (0 when 'hidden'). */
  pct: number;
  /**
   * How much of the total the viewer may see, so that no one can work out another person's
   * balance from it:
   * - 'exact': the sum counts at least two people other than the viewer, or only the viewer;
   * - 'hidden': it counts exactly one other person. Not in it, the total would be their balance;
   *   in it with them, total − own balance would be. Even a rounded figure isn't shown: the
   *   viewer can move their own balance (an investment's value is typed in) and watch where the
   *   rounding steps, which gives the other balance to the cent. Progress shows again once a
   *   third person is in.
   */
  totalShown: 'exact' | 'hidden';
  /** totalShown === 'hidden' (kept for the views and older callers). */
  totalHidden: boolean;
  /** The members' currency (they all have the same one), or null when no one is in it. */
  currency: string | null;
  /** Members' display names (the viewer's own included), by name. */
  members: string[];
  /** The viewer's own linked account, or null when they aren't in it. */
  mine: { accountId: number; accountName: string; balanceCents: number } | null;
  /** The viewer started it (only they can rename or archive it). */
  isCreator: boolean;
}

export interface NewSharedGoal {
  name: string;
  targetCents: number;
  byMonth: string | null;
}

export type SharedGoalResult = { ok: true; id: number } | { ok: false; error: 'duplicate' | 'invalid' | 'bad_account' };
/** 'other_currency': the people in it use another currency than the one joining (totals are never converted). */
export type SharedJoinResult = 'ok' | 'not_found' | 'bad_account' | 'other_currency';
export type SharedGoalEdit = 'ok' | 'not_found' | 'forbidden' | 'duplicate' | 'invalid';

const MAX_SHARED_TARGET = 100_000_000_000;
const sharedTargetOk = (c: number): boolean => Number.isInteger(c) && c > 0 && c <= MAX_SHARED_TARGET;
const sharedNameOk = (s: string): boolean => s.length >= 1 && s.length <= 60;

/**
 * Sum of the members' linked accounts for goal `g` (balance SQL bound: entries dated before
 * `?`). An account counts only while it still belongs to that member and is a savings or
 * investment account.
 */
const SHARED_TOTAL_SQL = `(SELECT COALESCE(SUM(${BALANCE_SQL}), 0) FROM household_members hm
   JOIN accounts a ON a.id = hm.account_id AND a.user_id = hm.user_id
   WHERE hm.goal_id = g.id AND a.kind IN ('savings','investment'))`;

/**
 * Shared household goals. Not tied to the signed-in person through AsyncLocalStorage: every
 * method takes the viewer's id explicitly and returns only what that viewer may see (the goal,
 * the total, member names, and their own linked account).
 */
export function createHouseholdRepo(db: Db, defaultCurrency = 'USD') {
  interface Row {
    id: number;
    name: string;
    targetCents: number;
    byMonth: string | null;
    totalCents: number;
    isCreator: number;
    myAccountId: number | null;
    myAccountName: string | null;
  }
  // `before` binds the balance SQL (entries dated before the day after the viewer's today).
  const SELECT = `
    SELECT g.id, g.name, g.target_cents AS targetCents, g.by_month AS byMonth,
           ${SHARED_TOTAL_SQL} AS totalCents,
           (g.created_by IS NOT NULL AND g.created_by = ?) AS isCreator,
           me.account_id AS myAccountId,
           (SELECT a.name FROM accounts a WHERE a.id = me.account_id AND a.user_id = me.user_id) AS myAccountName
    FROM household_goals g
    LEFT JOIN household_members me ON me.goal_id = g.id AND me.user_id = ?
    WHERE g.archived = 0`;

  const myBalance = (viewerId: number, accountId: number, before: string): number =>
    (db.prepare(`SELECT ${BALANCE_SQL} AS n FROM accounts a WHERE a.id = ? AND a.user_id = ?`).get(before, accountId, viewerId) as
      { n: number } | undefined)?.n ?? 0;

  const membersOf = (goalId: number): Array<{ id: number; name: string; currency: string }> =>
    db.prepare(
      `SELECT u.id, u.display_name AS name, COALESCE(u.currency, ?) AS currency
       FROM household_members m JOIN users u ON u.id = m.user_id
       WHERE m.goal_id = ? ORDER BY u.display_name COLLATE NOCASE, u.id`,
    ).all(defaultCurrency, goalId) as Array<{ id: number; name: string; currency: string }>;

  const currencyOf = (userId: number): string =>
    (db.prepare('SELECT currency FROM users WHERE id = ?').pluck().get(userId) as string | null | undefined) ?? defaultCurrency;

  const toGoal = (viewerId: number, r: Row, before: string): SharedGoal => {
    const people = membersOf(r.id);
    const others = people.filter((p) => p.id !== viewerId).length;
    const totalShown: SharedGoal['totalShown'] = others === 1 ? 'hidden' : 'exact';
    const raw = Math.min(1, Math.max(0, r.totalCents / r.targetCents));
    return {
      id: r.id,
      name: r.name,
      targetCents: r.targetCents,
      byMonth: r.byMonth,
      totalCents: totalShown === 'exact' ? r.totalCents : 0,
      pct: totalShown === 'exact' ? raw : 0,
      totalShown,
      totalHidden: totalShown === 'hidden',
      currency: people[0]?.currency ?? null,
      members: people.map((p) => p.name),
      mine: r.myAccountId !== null && r.myAccountName !== null
        ? { accountId: r.myAccountId, accountName: r.myAccountName, balanceCents: myBalance(viewerId, r.myAccountId, before) }
        : null,
      isCreator: r.isCreator === 1,
    };
  };

  /** The viewer's own open savings/investment account (ownership checked in SQL). */
  const ownSavingAccount = (viewerId: number, accountId: number): boolean =>
    db.prepare(
      `SELECT EXISTS (SELECT 1 FROM accounts WHERE id = ? AND user_id = ? AND kind IN ('savings','investment') AND archived = 0)`,
    ).pluck().get(accountId, viewerId) === 1;

  /** Join (or switch the linked account). Ownership of the account is part of the INSERT. */
  const joinStmt = db.prepare(
    `INSERT INTO household_members (goal_id, user_id, account_id)
     SELECT g.id, a.user_id, a.id FROM household_goals g, accounts a
     WHERE g.id = ? AND g.archived = 0
       AND a.id = ? AND a.user_id = ? AND a.kind IN ('savings','investment') AND a.archived = 0
     ON CONFLICT (goal_id, user_id) DO UPDATE SET account_id = excluded.account_id`,
  );

  const creatorCheck = (viewerId: number, goalId: number): 'ok' | 'not_found' | 'forbidden' => {
    const row = db.prepare('SELECT created_by AS createdBy FROM household_goals WHERE id = ? AND archived = 0').get(goalId) as
      { createdBy: number | null } | undefined;
    if (!row) return 'not_found';
    return row.createdBy !== null && row.createdBy === viewerId ? 'ok' : 'forbidden';
  };

  const self = {
    /** Every open shared goal (everyone sees the list), by name. */
    list(viewerId: number, today: string): SharedGoal[] {
      const before = nextDay(today);
      return (db.prepare(`${SELECT} ORDER BY g.name COLLATE NOCASE`).all(before, viewerId, viewerId) as Row[])
        .map((r) => toGoal(viewerId, r, before));
    },

    get(viewerId: number, goalId: number, today: string): SharedGoal | undefined {
      const before = nextDay(today);
      const r = db.prepare(`${SELECT} AND g.id = ?`).get(before, viewerId, viewerId, goalId) as Row | undefined;
      return r ? toGoal(viewerId, r, before) : undefined;
    },

    /**
     * Progress of the open goals the viewer is in (for hh-<id>-<pct> badges and their pushes):
     * the same value the viewer is shown, so a goal with exactly one other person in it (whose
     * total is hidden) has none.
     */
    progressFor(viewerId: number, today: string): Array<{ id: number; pct: number }> {
      return (db.prepare(
        `SELECT g.id, g.target_cents AS target, ${SHARED_TOTAL_SQL} AS total
         FROM household_goals g JOIN household_members me ON me.goal_id = g.id AND me.user_id = ?
         WHERE g.archived = 0
           AND (SELECT COUNT(*) FROM household_members o WHERE o.goal_id = g.id AND o.user_id <> ?) <> 1
         ORDER BY g.id`,
      ).all(nextDay(today), viewerId, viewerId) as Array<{ id: number; target: number; total: number }>)
        .map((g) => ({ id: g.id, pct: Math.min(1, Math.max(0, g.total / g.target)) }));
    },

    /** People in an open goal (to award badges / notify everyone). */
    memberIds(goalId: number): number[] {
      return db.prepare(
        `SELECT m.user_id FROM household_members m JOIN household_goals g ON g.id = m.goal_id
         WHERE m.goal_id = ? AND g.archived = 0 ORDER BY m.user_id`,
      ).pluck().all(goalId) as number[];
    },

    /** Anyone can start one; with `accountId` the starter joins it with that account. */
    create(viewerId: number, input: NewSharedGoal, accountId: number | null = null): SharedGoalResult {
      const name = input.name.trim();
      if (!sharedNameOk(name) || !sharedTargetOk(input.targetCents) || (input.byMonth !== null && !isMonth(input.byMonth))) {
        return { ok: false, error: 'invalid' };
      }
      return db.transaction((): SharedGoalResult => {
        if (accountId !== null && !ownSavingAccount(viewerId, accountId)) return { ok: false, error: 'bad_account' };
        let id: number;
        try {
          id = Number(db.prepare('INSERT INTO household_goals (name, target_cents, by_month, created_by) VALUES (?, ?, ?, ?)')
            .run(name, input.targetCents, input.byMonth, viewerId).lastInsertRowid);
        } catch (err) {
          if (isConstraint(err, 'UNIQUE')) return { ok: false, error: 'duplicate' };
          throw err;
        }
        if (accountId !== null && joinStmt.run(id, accountId, viewerId).changes === 0) throw new Error('join after create failed');
        return { ok: true, id };
      })();
    },

    /**
     * Join with one of the viewer's own savings/investment accounts (or switch it). Only people
     * with the same currency share a goal: amounts are added up as they are, never converted.
     */
    join(viewerId: number, goalId: number, accountId: number): SharedJoinResult {
      return db.transaction((): SharedJoinResult => {
        if (db.prepare('SELECT EXISTS (SELECT 1 FROM household_goals WHERE id = ? AND archived = 0)').pluck().get(goalId) !== 1) {
          return 'not_found';
        }
        const mine = currencyOf(viewerId);
        if (membersOf(goalId).some((p) => p.id !== viewerId && p.currency !== mine)) return 'other_currency';
        return joinStmt.run(goalId, accountId, viewerId).changes > 0 ? 'ok' : 'bad_account';
      })();
    },

    /**
     * Would switching the viewer to `currency` put them in a goal with someone using another
     * one? (Settings refuses the change then: leave those goals first.)
     */
    currencyClash(viewerId: number, currency: string): string[] {
      return db.prepare(
        `SELECT DISTINCT g.name FROM household_goals g
         JOIN household_members me ON me.goal_id = g.id AND me.user_id = ?
         JOIN household_members o ON o.goal_id = g.id AND o.user_id <> ?
         JOIN users u ON u.id = o.user_id
         WHERE g.archived = 0 AND COALESCE(u.currency, ?) <> ?
         ORDER BY g.name COLLATE NOCASE`,
      ).pluck().all(viewerId, viewerId, defaultCurrency, currency) as string[];
    },

    /** Leave anytime: the viewer's account stops counting toward the total. */
    leave(viewerId: number, goalId: number): boolean {
      return db.prepare('DELETE FROM household_members WHERE goal_id = ? AND user_id = ?').run(goalId, viewerId).changes > 0;
    },

    /** Creator only: name, target and month. */
    update(viewerId: number, goalId: number, input: NewSharedGoal): SharedGoalEdit {
      const name = input.name.trim();
      if (!sharedNameOk(name) || !sharedTargetOk(input.targetCents) || (input.byMonth !== null && !isMonth(input.byMonth))) {
        return 'invalid';
      }
      return db.transaction((): SharedGoalEdit => {
        const c = creatorCheck(viewerId, goalId);
        if (c !== 'ok') return c;
        try {
          db.prepare('UPDATE household_goals SET name = ?, target_cents = ?, by_month = ? WHERE id = ? AND created_by = ? AND archived = 0')
            .run(name, input.targetCents, input.byMonth, goalId, viewerId);
        } catch (err) {
          if (isConstraint(err, 'UNIQUE')) return 'duplicate';
          throw err;
        }
        return 'ok';
      })();
    },

    /** Creator only: hides it for everyone (badges already earned stay). */
    archive(viewerId: number, goalId: number): 'ok' | 'not_found' | 'forbidden' {
      return db.transaction(() => {
        const c = creatorCheck(viewerId, goalId);
        if (c !== 'ok') return c;
        db.prepare('UPDATE household_goals SET archived = 1 WHERE id = ? AND created_by = ?').run(goalId, viewerId);
        return 'ok' as const;
      })();
    },
  };
  return self;
}

export type HouseholdRepo = ReturnType<typeof createHouseholdRepo>;
