import type { Db } from './index.js';
import { MAX_CENTS } from '../money.js';
import { isDate, isMonth, lastMonths, monthEnd, monthStart, nextDay, nextMonth, prevMonth, type Month } from '../months.js';
import { CADENCES, catchUp, dueDates, type Cadence, type PostResult } from '../recurring.js';
import { earnedCodes, isMilestone, sortMilestones, type BadgeFacts, type BadgeNames } from '../habits.js';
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
  /** The repeating rule that posted it, or null when the person entered it. */
  recurringId: number | null;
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

/** A deleted spending/income entry, exactly as it was (for Undo). */
export interface UndoEntry {
  id: number;
  kind: Kind;
  date: string;
  amountCents: number;
  categoryId: number;
  accountId: number | null;
  note: string;
  recurringId: number | null;
}

/** A combo the person enters often (one tap fills the form). */
export interface Favorite {
  kind: Kind;
  categoryId: number;
  categoryName: string;
  amountCents: number;
  note: string;
  uses: number;
}

/** A recent note and the category it was last used with, per type. */
export interface NoteMemory {
  note: string;
  expense: number | null;
  income: number | null;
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
  recurring_id: number | null;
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
  recurringId: r.recurring_id,
});

/**
 * Spending and income rows. Whose entry it is and what kind it is are read from the entry
 * itself (one rule everywhere); the category is joined only for its name and colour.
 */
const ENTRY_SELECT = `
  SELECT e.id, e.date, e.amount_cents, e.category_id, e.note, e.recurring_id,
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

// ---- push notification settings (shared by the user-scoped repo and the notifier's) ----

/** Which pushes a person wants. A missing notify_settings row means DEFAULT_NOTIFY. */
export interface NotifySettings {
  /** Local hour (0–23) for the daily reminder; null = off. */
  remindHour: number | null;
  budget: boolean;
  goals: boolean;
  recap: boolean;
  recurring: boolean;
}

export const DEFAULT_NOTIFY: Readonly<NotifySettings> = { remindHour: 20, budget: true, goals: true, recap: true, recurring: false };

/** Phones/browsers kept per person (the oldest goes when another is added). */
export const MAX_PUSH_SUBSCRIPTIONS = 10;

interface NotifySettingsRow {
  remindHour: number | null;
  budget: number;
  goals: number;
  recap: number;
  recurring: number;
}

const NOTIFY_SETTINGS_SELECT =
  'SELECT remind_hour AS remindHour, budget, goals, recap, recurring FROM notify_settings';

const toNotifySettings = (r: NotifySettingsRow | undefined): NotifySettings =>
  r
    ? { remindHour: r.remindHour, budget: r.budget === 1, goals: r.goals === 1, recap: r.recap === 1, recurring: r.recurring === 1 }
    : { ...DEFAULT_NOTIFY };

/**
 * Forget the badges (and their push dedupe rows) one goal or category earned, when it is
 * deleted. Ids are reused by SQLite (no AUTOINCREMENT), and badges are never revoked otherwise:
 * without this, a new goal that got a deleted goal's id could never earn its milestones.
 * `prefix` is e.g. 'goal-12-' or 'under-budget-3-5-' (GLOB, so 'goal-1-' never matches goal 12).
 */
function forgetBadges(db: Db, userId: number, prefix: string): void {
  db.prepare("DELETE FROM badges WHERE user_id = ? AND code GLOB ? || '*'").run(userId, prefix);
  db.prepare("DELETE FROM notify_log WHERE user_id = ? AND key GLOB 'badge:' || ? || '*'").run(userId, prefix);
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
  const money = moneyMethods(db, uid);

  // ---- repeating rules ----
  const RULE_SELECT = `
    SELECT r.id, r.kind, r.amount_cents AS amountCents, r.category_id AS categoryId, c.name AS categoryName,
           c.color AS categoryColor, r.account_id AS accountId, a.name AS accountName, r.note, r.cadence, r.day,
           r.next_date AS nextDate, r.paused
    FROM recurring r
    LEFT JOIN categories c ON c.id = r.category_id AND c.user_id = r.user_id
    LEFT JOIN accounts a ON a.id = r.account_id AND a.user_id = r.user_id`;
  const toRule = (r: RuleRow): RecurringRule => ({ ...r, paused: r.paused === 1 });
  const ruleRow = (id: number): RecurringRule | undefined => {
    const r = db.prepare(`${RULE_SELECT} WHERE r.id = ? AND r.user_id = ?`).get(id, uid()) as RuleRow | undefined;
    return r && toRule(r);
  };
  const scheduleOk = (cadence: string, day: number, nextDate: string): boolean =>
    (CADENCES as readonly string[]).includes(cadence) && Number.isInteger(day)
    && (cadence === 'monthly' ? day >= 1 && day <= 31 : day >= 0 && day <= 6) && isDate(nextDate);
  /**
   * Is this a target the rule can post to? Spending/income: one of this person's categories of
   * that kind (an archived one only if the rule already had it). Deposits: an open savings or
   * investment account of theirs.
   */
  const targetOk = (kind: RecurringKind, categoryId: number | null, accountId: number | null, keepCategoryId: number | null = null): boolean => {
    if (kind === 'deposit') {
      if (accountId === null || categoryId !== null) return false;
      const a = db.prepare('SELECT kind, archived FROM accounts WHERE id = ? AND user_id = ?')
        .get(accountId, uid()) as { kind: AccountKind; archived: number } | undefined;
      return Boolean(a && a.archived === 0 && isSaving(a.kind));
    }
    if (categoryId === null || accountId !== null) return false;
    const c = db.prepare('SELECT kind, archived FROM categories WHERE id = ? AND user_id = ?')
      .get(categoryId, uid()) as { kind: Kind; archived: number } | undefined;
    return Boolean(c && c.kind === kind && (c.archived === 0 || categoryId === keepCategoryId));
  };

  /** See the repo method of the same name. */
  const activityDates = (upTo: string): string[] =>
    (db.prepare(
      `SELECT date FROM entries
       WHERE user_id = ? AND kind IN ('expense','income','deposit','withdrawal') AND recurring_id IS NULL AND date <= ?
       UNION
       SELECT date FROM checkins WHERE user_id = ? AND date <= ?
       ORDER BY date`,
    ).all(uid(), upTo, uid(), upTo) as Array<{ date: string }>).map((r) => r.date);
  const spentDates = (from: string, to: string): string[] =>
    (db.prepare(
      "SELECT DISTINCT date FROM entries WHERE user_id = ? AND kind = 'expense' AND date >= ? AND date <= ? ORDER BY date",
    ).all(uid(), from, to) as Array<{ date: string }>).map((r) => r.date);

  return {
    ...money,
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
        .prepare('SELECT (SELECT COUNT(*) FROM entries WHERE category_id = ?) + (SELECT COUNT(*) FROM recurring WHERE category_id = ?) AS n')
        .get(id, id) as { n: number };
      if (n > 0) return 'has_entries'; // repeating rules hold on to it too
      db.transaction(() => {
        if (db.prepare('DELETE FROM categories WHERE id = ? AND user_id = ?').run(id, uid()).changes > 0) {
          forgetBadges(db, uid(), `under-budget-3-${id}-`);
        }
      })();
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

    /**
     * Delete a spending/income entry and return everything needed to put it back exactly
     * (Undo). undefined if it isn't this person's spending or income.
     */
    deleteEntryForUndo(id: number): UndoEntry | undefined {
      return db.transaction((): UndoEntry | undefined => {
        const r = db.prepare(
          `SELECT id, kind, date, amount_cents AS amountCents, category_id AS categoryId, account_id AS accountId,
                  note, recurring_id AS recurringId
           FROM entries WHERE id = ? AND user_id = ? AND kind IN ('expense','income')`,
        ).get(id, uid()) as UndoEntry | undefined;
        if (!r) return undefined;
        db.prepare('DELETE FROM entries WHERE id = ? AND user_id = ?').run(id, uid());
        return r;
      })();
    },

    /**
     * Undo a delete: put the entry back with its fields — under its old id when that's still
     * free, otherwise a new one (ids are reused, and the next entry anyone saves may have taken
     * it). `nonce` is the token's one-time id, recorded here so the same token never restores
     * twice (false the second time). Also refused (false) when the values don't check out for
     * this person (category not theirs or of another kind, account that can't take it). A
     * repeating rule that was deleted since is dropped from the link.
     */
    restoreEntry(e: UndoEntry, nonce: string): boolean {
      if (!Number.isInteger(e.id) || e.id <= 0 || !isDate(e.date) || !amountOk(e.amountCents) || e.note.length > 200) return false;
      if (e.kind !== 'expense' && e.kind !== 'income') return false;
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return false;
      return db.transaction((): boolean => {
        if (ownCategoryKind(e.categoryId) !== e.kind) return false;
        if (!accountTakes(e.accountId, e.kind, e.accountId)) return false;
        // spend the token (once per person; pruned with the rest of notify_log)
        if (db.prepare('INSERT OR IGNORE INTO notify_log (user_id, key) VALUES (?, ?)').run(uid(), `undo:${nonce}`).changes === 0) {
          return false;
        }
        const ruleId = e.recurringId !== null
          && db.prepare('SELECT 1 FROM recurring WHERE id = ? AND user_id = ?').get(e.recurringId, uid())
          ? e.recurringId : null;
        const free = db.prepare('SELECT 1 FROM entries WHERE id = ?').get(e.id) === undefined;
        db.prepare(
          `INSERT INTO entries (id, user_id, kind, date, amount_cents, category_id, account_id, note, recurring_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(free ? e.id : null, uid(), e.kind, e.date, e.amountCents, e.categoryId, e.accountId, e.note, ruleId);
        return true;
      })();
    },

    /**
     * How many entries the person made themselves in each category since `since` (repeating
     * ones don't count: they weren't picked). For ordering the category chips.
     */
    categoryUse(since: string): Map<number, number> {
      const rows = db.prepare(
        `SELECT e.category_id AS id, COUNT(*) AS n FROM entries e
         WHERE e.user_id = ? AND ${SPEND_OR_INCOME} AND e.recurring_id IS NULL AND e.date >= ?
         GROUP BY e.category_id`,
      ).all(uid(), since) as Array<{ id: number; n: number }>;
      return new Map(rows.map((r) => [r.id, r.n]));
    },

    /**
     * The person's most frequent (kind, category, amount, note) combos since `since`, used at
     * least `minUses` times, entered by hand, in active categories. Most used first.
     */
    favorites(since: string, limit = 6, minUses = 3): Favorite[] {
      return db.prepare(
        `SELECT e.kind, e.category_id AS categoryId, c.name AS categoryName, e.amount_cents AS amountCents,
                MAX(e.note) AS note, COUNT(*) AS uses
         FROM entries e JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id
         WHERE e.user_id = ? AND ${SPEND_OR_INCOME} AND e.recurring_id IS NULL AND e.date >= ? AND c.archived = 0
         GROUP BY e.kind, e.category_id, e.amount_cents, lower(trim(e.note))
         HAVING COUNT(*) >= ?
         ORDER BY uses DESC, MAX(e.id) DESC
         LIMIT ?`,
      ).all(uid(), since, minUses, limit) as Favorite[];
    },

    /**
     * Recent distinct notes (newest first, up to `limit`) and, per type, the category the note
     * was last used with — null when that category has since been hidden.
     */
    noteMemory(limit = 60): NoteMemory[] {
      const rows = db.prepare(
        `SELECT trim(e.note) AS note, e.kind, e.category_id AS categoryId, c.archived
         FROM entries e JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id
         WHERE e.user_id = ? AND ${SPEND_OR_INCOME} AND trim(e.note) <> ''
         ORDER BY e.id DESC LIMIT 2000`,
      ).all(uid()) as Array<{ note: string; kind: Kind; categoryId: number; archived: number }>;
      const byNote = new Map<string, NoteMemory & { seen: Set<Kind> }>();
      for (const r of rows) {
        const key = r.note.toLowerCase();
        let m = byNote.get(key);
        if (!m) {
          if (byNote.size >= limit) continue;
          m = { note: r.note, expense: null, income: null, seen: new Set() };
          byNote.set(key, m);
        }
        if (m.seen.has(r.kind)) continue; // only the latest use per type counts
        m.seen.add(r.kind);
        m[r.kind] = r.archived === 0 ? r.categoryId : null;
      }
      return [...byNote.values()].map(({ note, expense, income }) => ({ note, expense, income }));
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

    // ---- habits: activity, check-ins, badges ----
    /**
     * Activity days up to `upTo` (inclusive), oldest first: days with an entry the person made
     * themselves (spending, income, money added to or taken out of savings; repeating entries
     * don't count), and "Nothing spent today" check-ins.
     */
    activityDates: (upTo: string): string[] => activityDates(upTo),

    /** Is `date` an activity day? */
    isActivityDay(date: string): boolean {
      return db.prepare(
        `SELECT EXISTS (SELECT 1 FROM entries
                        WHERE user_id = ? AND date = ? AND kind IN ('expense','income','deposit','withdrawal') AND recurring_id IS NULL)
             OR EXISTS (SELECT 1 FROM checkins WHERE user_id = ? AND date = ?) AS yes`,
      ).pluck().get(uid(), date, uid(), date) === 1;
    },

    /** Dates with spending (repeating entries too) from `from` up to `to` (both inclusive). */
    spentDates: (from: string, to: string): string[] => spentDates(from, to),

    /** "Nothing spent today". True if it's new (a second one the same day changes nothing). */
    checkIn(date: string): boolean {
      if (!isDate(date)) return false;
      return db.prepare('INSERT OR IGNORE INTO checkins (user_id, date) VALUES (?, ?)').run(uid(), date).changes > 0;
    },

    /** Added to savings/investments minus taken out, in `month`. */
    savedInMonth(month: Month): number {
      return sumOf(db.prepare(
        `SELECT SUM(CASE kind WHEN 'deposit' THEN amount_cents ELSE -amount_cents END) AS n FROM entries
         WHERE user_id = ? AND kind IN ('deposit','withdrawal') AND date >= ? AND date < ?`,
      ).get(uid(), monthStart(month), monthEnd(month)));
    },

    /** Earned badges, newest first. */
    listBadges(): Array<{ code: string; earnedOn: string; seen: boolean }> {
      return (db.prepare(
        'SELECT code, earned_on AS earnedOn, seen FROM badges WHERE user_id = ? ORDER BY earned_on DESC, code',
      ).all(uid()) as Array<{ code: string; earnedOn: string; seen: number }>).map((b) => ({ ...b, seen: b.seen === 1 }));
    },

    /** Names that badge codes refer to: this person's goals and categories, and shared goals they're in. */
    badgeNames(): BadgeNames {
      const pairs = (sql: string): Map<number, string> =>
        new Map((db.prepare(sql).all(uid()) as Array<{ id: number; name: string }>).map((r) => [r.id, r.name]));
      return {
        goals: pairs('SELECT id, name FROM goals WHERE user_id = ?'),
        categories: pairs('SELECT id, name FROM categories WHERE user_id = ?'),
        household: pairs(
          `SELECT g.id, g.name FROM household_goals g
           JOIN household_members m ON m.goal_id = g.id WHERE m.user_id = ?`,
        ),
      };
    },

    /**
     * Stores every badge the person has earned and doesn't have yet (earned on `today`). Never
     * removes one. Safe to call any number of times. Returns the codes that are new.
     */
    checkBadges(today: string): string[] {
      const thisMonth = today.slice(0, 7);
      const activity = activityDates(today);
      const first = activity[0];
      const hasEntry = db.prepare('SELECT EXISTS (SELECT 1 FROM entries WHERE user_id = ?)').pluck().get(uid()) === 1;
      const budgets = db.prepare(
        `SELECT b.month, b.category_id AS categoryId, b.limit_cents AS limitCents,
                COALESCE((SELECT SUM(e.amount_cents) FROM entries e
                          WHERE e.user_id = c.user_id AND e.category_id = c.id AND e.kind = 'expense'
                            AND e.date >= b.month || '-01' AND e.date < date(b.month || '-01', '+1 month')), 0) AS spentCents
         FROM budgets b JOIN categories c ON c.id = b.category_id
         WHERE c.user_id = ? AND c.kind = 'expense' AND b.month < ?`,
      ).all(uid(), thisMonth) as BadgeFacts['budgets'];
      const goals = money.listGoals(today)
        .filter((g) => g.kind === 'save')
        .map((g) => ({ id: g.id, pct: g.progress.pct }));
      // shared goals the person is in: the same total everyone sees (createHouseholdRepo)
      const household = createHouseholdRepo(db).progressFor(uid(), today);
      const codes = earnedCodes({
        today,
        activity,
        hasEntry,
        spentDates: first ? spentDates(`${first.slice(0, 7)}-01`, today) : [],
        budgets,
        goals,
        household,
      });
      const ins = db.prepare('INSERT OR IGNORE INTO badges (user_id, code, earned_on) VALUES (?, ?, ?)');
      return db.transaction(() => codes.filter((c) => ins.run(uid(), c, today).changes > 0))();
    },

    /** Goal milestones (own and shared) not celebrated yet; they're marked seen as they're returned. */
    takeMilestones(): string[] {
      return db.transaction(() => {
        const rows = db.prepare(
          "SELECT code, earned_on AS earnedOn FROM badges WHERE user_id = ? AND seen = 0 AND (code GLOB 'goal-*' OR code GLOB 'hh-*')",
        ).all(uid()) as Array<{ code: string; earnedOn: string }>;
        // oldest day first; within a day, by goal and then step in number order
        const days = [...new Set(rows.map((r) => r.earnedOn))].sort();
        const codes = days.flatMap((d) => sortMilestones(rows.filter((r) => r.earnedOn === d).map((r) => r.code))).filter(isMilestone);
        const mark = db.prepare('UPDATE badges SET seen = 1 WHERE user_id = ? AND code = ?');
        for (const c of codes) mark.run(uid(), c);
        return codes;
      })();
    },

    /** Has `key` been noted for this person (a recap opened…)? */
    hasMark(key: string): boolean {
      return db.prepare('SELECT EXISTS (SELECT 1 FROM notify_log WHERE user_id = ? AND key = ?)').pluck().get(uid(), key) === 1;
    },

    /** Note `key` once for this person. True if it's new. */
    mark(key: string): boolean {
      return db.prepare('INSERT OR IGNORE INTO notify_log (user_id, key) VALUES (?, ?)').run(uid(), key).changes > 0;
    },

    // ---- push notifications (this person's own devices and choices) ----
    /**
     * Save this browser's push subscription for the signed-in person. The endpoint is UNIQUE:
     * if someone else had saved the same endpoint (another person signed in on the same phone
     * and browser), it moves to this person — that browser now gets this person's
     * notifications, never both. Keeps the newest MAX_PUSH_SUBSCRIPTIONS per person.
     */
    savePushSubscription(s: { endpoint: string; p256dh: string; auth: string }): void {
      db.transaction(() => {
        db.prepare(
          `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
           ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
             created_at = datetime('now'), last_ok_at = NULL, fails = 0`,
        ).run(uid(), s.endpoint, s.p256dh, s.auth);
        db.prepare(
          `DELETE FROM push_subscriptions WHERE user_id = ? AND id NOT IN (
             SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?)`,
        ).run(uid(), uid(), MAX_PUSH_SUBSCRIPTIONS);
      })();
    },

    /** Remove one of this person's own subscriptions (someone else's endpoint is left alone). */
    removePushSubscription(endpoint: string): boolean {
      return db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').run(endpoint, uid()).changes > 0;
    },

    pushSubscriptionCount(): number {
      return db.prepare('SELECT COUNT(*) FROM push_subscriptions WHERE user_id = ?').pluck().get(uid()) as number;
    },

    /** Which notifications this person wants (the defaults when they never chose). */
    notifySettings(): NotifySettings {
      return toNotifySettings(db.prepare(`${NOTIFY_SETTINGS_SELECT} WHERE user_id = ?`).get(uid()) as NotifySettingsRow | undefined);
    },

    setNotifySettings(s: NotifySettings): void {
      db.prepare(
        `INSERT INTO notify_settings (user_id, remind_hour, budget, goals, recap, recurring) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET remind_hour = excluded.remind_hour, budget = excluded.budget,
           goals = excluded.goals, recap = excluded.recap, recurring = excluded.recurring`,
      ).run(uid(), s.remindHour, s.budget ? 1 : 0, s.goals ? 1 : 0, s.recap ? 1 : 0, s.recurring ? 1 : 0);
    },

    /** Entries repeating rules made dated `date` (for the opt-in daily digest). */
    recurringPostedOn(date: string): Array<{ amountCents: number; name: string }> {
      return db.prepare(
        `SELECT e.amount_cents AS amountCents, COALESCE(c.name, a.name, '') AS name FROM entries e
         LEFT JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id
         LEFT JOIN accounts a ON a.id = e.account_id AND a.user_id = e.user_id
         WHERE e.user_id = ? AND e.recurring_id IS NOT NULL AND e.date = ? ORDER BY e.id`,
      ).all(uid(), date) as Array<{ amountCents: number; name: string }>;
    },

    // ---- repeating rules ----
    /** Active ones first (soonest next), then paused ones. */
    listRecurring(): RecurringRule[] {
      return (db.prepare(`${RULE_SELECT} WHERE r.user_id = ? ORDER BY r.paused, r.next_date, r.id`).all(uid()) as RuleRow[]).map(toRule);
    },

    getRecurring(id: number): RecurringRule | undefined {
      return ruleRow(id);
    },

    createRecurring(input: NewRecurring): RecurringResult {
      const categoryId = input.categoryId ?? null;
      const accountId = input.accountId ?? null;
      if (!amountOk(input.amountCents) || input.note.length > 200 || !scheduleOk(input.cadence, input.day, input.nextDate)) {
        return { ok: false, error: 'invalid' };
      }
      return db.transaction((): RecurringResult => {
        if (!targetOk(input.kind, categoryId, accountId)) return { ok: false, error: 'not_found' };
        const info = db.prepare(
          `INSERT INTO recurring (user_id, kind, amount_cents, category_id, account_id, note, cadence, day, next_date)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(uid(), input.kind, input.amountCents, categoryId, accountId, input.note, input.cadence, input.day, input.nextDate);
        return { ok: true, id: Number(info.lastInsertRowid) };
      })();
    },

    /** The kind and (for deposits) the account stay; leave categoryId out to keep it. */
    updateRecurring(id: number, patch: RecurringPatch): RecurringResult {
      if (!amountOk(patch.amountCents) || patch.note.length > 200 || !scheduleOk(patch.cadence, patch.day, patch.nextDate)) {
        return { ok: false, error: 'invalid' };
      }
      return db.transaction((): RecurringResult => {
        const cur = ruleRow(id);
        if (!cur) return { ok: false, error: 'not_found' };
        const categoryId = cur.kind === 'deposit' ? null : (patch.categoryId ?? cur.categoryId);
        if (!targetOk(cur.kind, categoryId, cur.accountId, cur.categoryId)) return { ok: false, error: 'not_found' };
        db.prepare(
          `UPDATE recurring SET amount_cents = ?, category_id = ?, note = ?, cadence = ?, day = ?, next_date = ?
           WHERE id = ? AND user_id = ?`,
        ).run(patch.amountCents, categoryId, patch.note, patch.cadence, patch.day, patch.nextDate, id, uid());
        return { ok: true, id };
      })();
    },

    /** Entries it already made stay (their link to it is cleared). */
    deleteRecurring(id: number): boolean {
      return db.prepare('DELETE FROM recurring WHERE id = ? AND user_id = ?').run(id, uid()).changes > 0;
    },

    /**
     * Pause or resume. Resuming doesn't post the dates missed while paused: the next date moves
     * on to the first one from today, keeping the rule's rhythm.
     */
    setPaused(id: number, paused: boolean, today: string): boolean {
      return db.transaction((): boolean => {
        const r = ruleRow(id);
        if (!r) return false;
        const next = paused ? r.nextDate : catchUp(r, r.nextDate, today);
        return db.prepare('UPDATE recurring SET paused = ?, next_date = ? WHERE id = ? AND user_id = ?')
          .run(paused ? 1 : 0, next, id, uid()).changes > 0;
      })();
    },

    /**
     * Post every occurrence that's due (next_date ≤ today) for every running rule, oldest first,
     * and move each rule's next date on. One transaction per rule; calling it again posts
     * nothing new. At most MAX_OCCURRENCES per rule per call (the rest come on the next call).
     * Deposits go through the same checks as Add money: one that's refused (the account was
     * hidden, say) is skipped and reported, never thrown. Cheap when nothing is due (one
     * indexed query).
     */
    postRecurring(today: string): PostResult {
      const result: PostResult = { posted: 0, skipped: [] };
      const due = db.prepare('SELECT id FROM recurring WHERE user_id = ? AND paused = 0 AND next_date <= ? ORDER BY next_date, id')
        .all(uid(), today) as Array<{ id: number }>;
      for (const { id } of due) {
        try {
          db.transaction(() => {
            const r = ruleRow(id);
            if (!r || r.paused || r.nextDate > today) return;
            const { dates, next } = dueDates(r, r.nextDate, today);
            for (const date of dates) {
              if (r.kind === 'deposit') {
                const d = money.recordDeposit({ accountId: r.accountId ?? 0, amountCents: r.amountCents, date, note: r.note }, today);
                if (!d.ok) {
                  result.skipped.push({ ruleId: r.id, date, error: d.error });
                  continue;
                }
                db.prepare('UPDATE entries SET recurring_id = ? WHERE id = ? AND user_id = ?').run(r.id, d.id, uid());
              } else {
                if (r.categoryId === null || ownCategoryKind(r.categoryId) !== r.kind) {
                  result.skipped.push({ ruleId: r.id, date, error: 'not_found' });
                  continue;
                }
                db.prepare(
                  `INSERT INTO entries (user_id, kind, date, amount_cents, category_id, note, recurring_id)
                   VALUES (?, ?, ?, ?, ?, ?, ?)`,
                ).run(uid(), r.kind, date, r.amountCents, r.categoryId, r.note, r.id);
              }
              result.posted++;
            }
            db.prepare('UPDATE recurring SET next_date = ? WHERE id = ? AND user_id = ?').run(next, r.id, uid());
          })();
        } catch (err) {
          result.skipped.push({ ruleId: id, date: today, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return result;
    },
  };
}

export type RecurringKind = 'expense' | 'income' | 'deposit';

export interface RecurringRule {
  id: number;
  kind: RecurringKind;
  amountCents: number;
  /** Spending/income rules. */
  categoryId: number | null;
  categoryName: string | null;
  categoryColor: string | null;
  /** Deposit rules: the savings or investment account. */
  accountId: number | null;
  accountName: string | null;
  note: string;
  cadence: Cadence;
  /** monthly: 1–31; weekly/biweekly: 0–6 (Sun–Sat). */
  day: number;
  nextDate: string;
  paused: boolean;
}
type RuleRow = Omit<RecurringRule, 'paused'> & { paused: number };

export interface NewRecurring {
  kind: RecurringKind;
  amountCents: number;
  categoryId?: number | null;
  accountId?: number | null;
  note: string;
  cadence: Cadence;
  day: number;
  nextDate: string;
}

export interface RecurringPatch {
  amountCents: number;
  categoryId?: number;
  note: string;
  cadence: Cadence;
  day: number;
  nextDate: string;
}

export type RecurringResult = { ok: true; id: number } | { ok: false; error: 'not_found' | 'invalid' };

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
  /** The repeating rule that posted it, or null. */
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
        // its goals go with it (ON DELETE CASCADE): forget their milestones too
        const goalIds = db.prepare('SELECT id FROM goals WHERE account_id = ? AND user_id = ?').pluck().all(id, uid()) as number[];
        db.prepare('DELETE FROM accounts WHERE id = ? AND user_id = ?').run(id, uid());
        for (const g of goalIds) forgetBadges(db, uid(), `goal-${g}-`);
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

    /** Everything logged on one day, newest first (spending, income, payments, moves, fixes, interest). */
    listDay(date: string): Activity[] {
      return db.prepare(
        `SELECT e.id, e.kind, e.date, e.amount_cents AS amountCents, e.note,
                c.name AS categoryName, c.color AS categoryColor,
                e.account_id AS accountId, a.name AS accountName,
                e.to_account_id AS toAccountId, t.name AS toAccountName, e.recurring_id AS recurringId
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
  /**
   * Sign someone out everywhere: their sessions, and their devices' push subscriptions (a phone
   * that was signed out must stop getting their notifications; a phone they're still using
   * subscribes again on its next signed-in page). Returns how many sessions ended.
   */
  const destroyUserSessions = (userId: number): number =>
    db.transaction((): number => {
      db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(userId);
      return db.prepare("DELETE FROM sessions WHERE json_extract(data, '$.userId') = ?").run(userId).changes;
    })();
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
        // repeating rules point at categories with RESTRICT: clear them before the cascade
        db.prepare('DELETE FROM recurring WHERE user_id = ?').run(userId);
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

    /** Everyone out: every session, and every device's push subscription. */
    clearSessions(): number {
      return db.transaction((): number => {
        db.prepare('DELETE FROM push_subscriptions').run();
        return db.prepare('DELETE FROM sessions').run().changes;
      })();
    },

    /** Signing out on one phone: that browser's subscription stops getting this person's pushes. */
    removePushSubscription(userId: number, endpoint: string): boolean {
      return db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(userId, endpoint).changes > 0;
    },
  };
}

export type AuthRepo = ReturnType<typeof createAuthRepo>;

// ---------- shared household goals (not scoped to one person) ----------

/** A shared goal as one person sees it. Never another member's account, balance or entries. */
export interface SharedGoal {
  id: number;
  name: string;
  targetCents: number;
  byMonth: string | null;
  /**
   * Sum of every member's linked account (savings/investment), as numbers (relabel-only).
   * 0 when `totalHidden`.
   */
  totalCents: number;
  /** total ÷ target, 0–1 (0 when `totalHidden`). */
  pct: number;
  /**
   * The viewer isn't in the goal and exactly one person is: the total would be that person's
   * exact balance, so it isn't shown (or sent) to anyone else until a second person joins.
   */
  totalHidden: boolean;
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
export function createHouseholdRepo(db: Db) {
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

  const membersOf = (goalId: number): string[] =>
    db.prepare(
      `SELECT u.display_name FROM household_members m JOIN users u ON u.id = m.user_id
       WHERE m.goal_id = ? ORDER BY u.display_name COLLATE NOCASE, u.id`,
    ).pluck().all(goalId) as string[];

  const toGoal = (viewerId: number, r: Row, before: string): SharedGoal => {
    const members = membersOf(r.id);
    const isMember = r.myAccountId !== null;
    const totalHidden = !isMember && members.length === 1;
    return {
      id: r.id,
      name: r.name,
      targetCents: r.targetCents,
      byMonth: r.byMonth,
      totalCents: totalHidden ? 0 : r.totalCents,
      pct: totalHidden ? 0 : Math.min(1, Math.max(0, r.totalCents / r.targetCents)),
      totalHidden,
      members,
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

    /** Progress of the open goals the viewer is in (for hh-<id>-<pct> badges). */
    progressFor(viewerId: number, today: string): Array<{ id: number; pct: number }> {
      return (db.prepare(
        `SELECT g.id, g.target_cents AS target, ${SHARED_TOTAL_SQL} AS total
         FROM household_goals g JOIN household_members me ON me.goal_id = g.id AND me.user_id = ?
         WHERE g.archived = 0 ORDER BY g.id`,
      ).all(nextDay(today), viewerId) as Array<{ id: number; target: number; total: number }>)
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

    /** Join with one of the viewer's own savings/investment accounts (or switch it). */
    join(viewerId: number, goalId: number, accountId: number): 'ok' | 'not_found' | 'bad_account' {
      return db.transaction(() => {
        if (db.prepare('SELECT EXISTS (SELECT 1 FROM household_goals WHERE id = ? AND archived = 0)').pluck().get(goalId) !== 1) {
          return 'not_found' as const;
        }
        return joinStmt.run(goalId, accountId, viewerId).changes > 0 ? 'ok' as const : 'bad_account' as const;
      })();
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

// ---------------------------------------------------------------- notifier (cross-user)

export interface PushTarget {
  id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface NotifyPerson {
  id: number;
  /** NULL = the server's TZ / CURRENCY. */
  timeZone: string | null;
  currency: string | null;
  subscriptions: number;
  settings: NotifySettings;
}

/**
 * What the push scheduler needs across people, and nothing more: who exists (id, zone,
 * currency, how many devices, their notification choices), each person's subscriptions, the
 * dedupe log, and server-wide values (the VAPID keys). Each person's own data is read through
 * `createRepo(db, id)`, which stays limited to that person.
 */
/** A device is dropped after this many failed sends in a row… */
export const PUSH_MAX_FAILS = 10;
/** …when it also hasn't taken a push for this many days. */
export const PUSH_STALE_DAYS = 7;

export function createNotifyRepo(db: Db) {
  return {
    /** A server-wide value (VAPID keys, the app's https origin), or undefined. */
    serverValue(name: string): string | undefined {
      return db.prepare('SELECT value FROM server_keys WHERE name = ?').pluck().get(name) as string | undefined;
    },

    /**
     * Store values only if none of the names is set yet (all or nothing), then return what is
     * stored. Two processes racing both end up with the same values.
     */
    initServerValues(values: Record<string, string>): Record<string, string> {
      return db.transaction(() => {
        const names = Object.keys(values);
        const have = names.filter((n) => db.prepare('SELECT EXISTS (SELECT 1 FROM server_keys WHERE name = ?)').pluck().get(n) === 1);
        if (have.length === 0) {
          const ins = db.prepare('INSERT INTO server_keys (name, value) VALUES (?, ?)');
          for (const n of names) ins.run(n, values[n]);
        }
        const out: Record<string, string> = {};
        for (const n of names) {
          const v = db.prepare('SELECT value FROM server_keys WHERE name = ?').pluck().get(n) as string | undefined;
          if (v !== undefined) out[n] = v;
        }
        return out;
      })();
    },

    /** Set a server-wide value once; returns the stored one (the first writer wins). */
    initServerValue(name: string, value: string): string {
      db.prepare('INSERT OR IGNORE INTO server_keys (name, value) VALUES (?, ?)').run(name, value);
      return db.prepare('SELECT value FROM server_keys WHERE name = ?').pluck().get(name) as string;
    },

    /** Everyone, with their zone, currency, device count and notification choices. */
    people(): NotifyPerson[] {
      const rows = db.prepare(
        `SELECT u.id, u.time_zone AS timeZone, u.currency,
                (SELECT COUNT(*) FROM push_subscriptions p WHERE p.user_id = u.id) AS subscriptions,
                s.user_id IS NOT NULL AS hasSettings, s.remind_hour AS remindHour, s.budget, s.goals, s.recap, s.recurring
         FROM users u LEFT JOIN notify_settings s ON s.user_id = u.id ORDER BY u.id`,
      ).all() as Array<{ id: number; timeZone: string | null; currency: string | null; subscriptions: number; hasSettings: number } & NotifySettingsRow>;
      return rows.map((r) => ({
        id: r.id,
        timeZone: r.timeZone,
        currency: r.currency,
        subscriptions: r.subscriptions,
        settings: toNotifySettings(r.hasSettings === 1 ? r : undefined),
      }));
    },

    /** One person's devices. */
    subscriptions(userId: number): PushTarget[] {
      return db.prepare('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ? ORDER BY id')
        .all(userId) as PushTarget[];
    },

    pushDelivered(id: number, at: string): void {
      db.prepare('UPDATE push_subscriptions SET last_ok_at = ?, fails = 0 WHERE id = ?').run(at, id);
    },

    /**
     * One more failed send (a delivery resets the count). A device that keeps failing for
     * anything but 404/410 (403 after a key change, 400, 413…) is dropped once it has failed
     * PUSH_MAX_FAILS times in a row and hasn't taken a push for PUSH_STALE_DAYS (counted from
     * when it subscribed if it never has). True: it was removed. The phone subscribes again the
     * next time the app is opened.
     */
    pushFailed(id: number, at: string): boolean {
      return db.transaction((): boolean => {
        db.prepare('UPDATE push_subscriptions SET fails = fails + 1 WHERE id = ?').run(id);
        return db.prepare(
          `DELETE FROM push_subscriptions WHERE id = ? AND fails >= ?
             AND COALESCE(last_ok_at, created_at) < datetime(?, ?)`,
        ).run(id, PUSH_MAX_FAILS, at, `-${PUSH_STALE_DAYS} days`).changes > 0;
      })();
    },

    /** The push service says this subscription is gone (404/410). */
    removeSubscription(id: number): void {
      db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(id);
    },

    /** Dedupe: true the first time `key` is claimed for this person, false ever after (until pruned). */
    claim(userId: number, key: string, at: string): boolean {
      return db.prepare('INSERT OR IGNORE INTO notify_log (user_id, key, sent_at) VALUES (?, ?, ?)').run(userId, key, at).changes > 0;
    },

    /** Give claims back (a push that reached no device), so the next tick can try again. */
    release(userId: number, keys: string[]): void {
      const del = db.prepare('DELETE FROM notify_log WHERE user_id = ? AND key = ?');
      db.transaction(() => {
        for (const k of keys) del.run(userId, k);
      })();
    },

    /** Forget dedupe rows older than `before` ('YYYY-MM-DD HH:MM:SS', UTC). */
    pruneLog(before: string): number {
      return db.prepare('DELETE FROM notify_log WHERE sent_at < ?').run(before).changes;
    },
  };
}

export type NotifyRepo = ReturnType<typeof createNotifyRepo>;
