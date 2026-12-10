import type { Db } from './index.js';
import { lastMonths, monthEnd, monthStart, prevMonth, type Month } from '../months.js';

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

export function seedCategoriesIfEmpty(db: Db): void {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM categories').get() as { n: number };
  if (n > 0) return;
  const ins = db.prepare('INSERT INTO categories (name, kind, color) VALUES (?, ?, ?)');
  db.transaction(() => {
    for (const row of SEED) ins.run(...row);
  })();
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

const ENTRY_SELECT = `
  SELECT e.id, e.date, e.amount_cents, e.category_id, e.note,
         c.name AS category_name, c.kind AS category_kind, c.color AS category_color
  FROM entries e JOIN categories c ON c.id = e.category_id`;

export type CategoryResult =
  | { ok: true; id: number }
  | { ok: false; error: 'duplicate' | 'not_found' };

export type DeleteCategoryResult = 'ok' | 'not_found' | 'has_entries';

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE';
}

export function createRepo(db: Db) {
  return {
    // ---- categories ----
    listCategories(opts: { kind?: Kind; includeArchived?: boolean } = {}): Category[] {
      const where: string[] = [];
      const params: unknown[] = [];
      if (opts.kind) {
        where.push('kind = ?');
        params.push(opts.kind);
      }
      if (!opts.includeArchived) where.push('archived = 0');
      const sql = `SELECT id, name, kind, color, archived FROM categories
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY kind DESC, name COLLATE NOCASE`;
      return (db.prepare(sql).all(...params) as CategoryRow[]).map(toCategory);
    },

    getCategory(id: number): Category | undefined {
      const r = db
        .prepare('SELECT id, name, kind, color, archived FROM categories WHERE id = ?')
        .get(id) as CategoryRow | undefined;
      return r && toCategory(r);
    },

    createCategory(input: { name: string; kind: Kind; color: string }): CategoryResult {
      try {
        const info = db
          .prepare('INSERT INTO categories (name, kind, color) VALUES (?, ?, ?)')
          .run(input.name, input.kind, input.color);
        return { ok: true, id: Number(info.lastInsertRowid) };
      } catch (err) {
        if (isUniqueViolation(err)) return { ok: false, error: 'duplicate' };
        throw err;
      }
    },

    updateCategory(id: number, input: { name?: string; color?: string }): CategoryResult {
      const cur = this.getCategory(id);
      if (!cur) return { ok: false, error: 'not_found' };
      try {
        db.prepare('UPDATE categories SET name = ?, color = ? WHERE id = ?').run(
          input.name ?? cur.name,
          input.color ?? cur.color,
          id,
        );
        return { ok: true, id };
      } catch (err) {
        if (isUniqueViolation(err)) return { ok: false, error: 'duplicate' };
        throw err;
      }
    },

    setArchived(id: number, archived: boolean): boolean {
      return db.prepare('UPDATE categories SET archived = ? WHERE id = ?').run(archived ? 1 : 0, id)
        .changes > 0;
    },

    /** Refuses when entries exist — archive instead. */
    deleteCategory(id: number): DeleteCategoryResult {
      if (!this.getCategory(id)) return 'not_found';
      const { n } = db
        .prepare('SELECT COUNT(*) AS n FROM entries WHERE category_id = ?')
        .get(id) as { n: number };
      if (n > 0) return 'has_entries';
      db.prepare('DELETE FROM categories WHERE id = ?').run(id);
      return 'ok';
    },

    // ---- entries ----
    createEntry(e: NewEntry): number {
      const info = db
        .prepare('INSERT INTO entries (date, amount_cents, category_id, note) VALUES (?, ?, ?, ?)')
        .run(e.date, e.amountCents, e.categoryId, e.note);
      return Number(info.lastInsertRowid);
    },

    getEntry(id: number): Entry | undefined {
      const r = db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(id) as EntryRow | undefined;
      return r && toEntry(r);
    },

    updateEntry(id: number, e: NewEntry): boolean {
      return (
        db
          .prepare(
            `UPDATE entries SET date = ?, amount_cents = ?, category_id = ?, note = ?,
               updated_at = datetime('now') WHERE id = ?`,
          )
          .run(e.date, e.amountCents, e.categoryId, e.note, id).changes > 0
      );
    },

    deleteEntry(id: number): boolean {
      return db.prepare('DELETE FROM entries WHERE id = ?').run(id).changes > 0;
    },

    /** Newest first. */
    listEntries(month: Month): Entry[] {
      return (
        db
          .prepare(`${ENTRY_SELECT} WHERE e.date >= ? AND e.date < ? ORDER BY e.date DESC, e.id DESC`)
          .all(monthStart(month), monthEnd(month)) as EntryRow[]
      ).map(toEntry);
    },

    /** Inclusive month range, oldest first (for CSV export). */
    listEntriesBetween(from: Month, to: Month): Entry[] {
      return (
        db
          .prepare(`${ENTRY_SELECT} WHERE e.date >= ? AND e.date < ? ORDER BY e.date, e.id`)
          .all(monthStart(from), monthEnd(to)) as EntryRow[]
      ).map(toEntry);
    },

    countEntriesBetween(from: Month, to: Month): number {
      const r = db
        .prepare('SELECT COUNT(*) AS n FROM entries WHERE date >= ? AND date < ?')
        .get(monthStart(from), monthEnd(to)) as { n: number };
      return r.n;
    },

    // ---- totals ----
    monthTotals(month: Month): MonthTotals {
      const rows = db
        .prepare(
          `SELECT c.kind AS kind, COALESCE(SUM(e.amount_cents), 0) AS cents
           FROM entries e JOIN categories c ON c.id = e.category_id
           WHERE e.date >= ? AND e.date < ? GROUP BY c.kind`,
        )
        .all(monthStart(month), monthEnd(month)) as Array<{ kind: Kind; cents: number }>;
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
           WHERE c.kind = 'expense' AND e.date >= ? AND e.date < ?
           GROUP BY c.id ORDER BY cents DESC, c.name COLLATE NOCASE`,
        )
        .all(monthStart(month), monthEnd(month)) as CategorySpend[];
    },

    /** Spending per month for the `n` months ending at `endMonth`; zero months included. */
    spendingSeries(endMonth: Month, n = 12): Array<{ month: Month; cents: number }> {
      const months = lastMonths(endMonth, n);
      const first = months[0] as Month;
      const rows = db
        .prepare(
          `SELECT substr(e.date, 1, 7) AS month, SUM(e.amount_cents) AS cents
           FROM entries e JOIN categories c ON c.id = e.category_id
           WHERE c.kind = 'expense' AND e.date >= ? AND e.date < ?
           GROUP BY month`,
        )
        .all(monthStart(first), monthEnd(endMonth)) as Array<{ month: Month; cents: number }>;
      const byMonth = new Map(rows.map((r) => [r.month, r.cents]));
      return months.map((month) => ({ month, cents: byMonth.get(month) ?? 0 }));
    },

    // ---- budgets ----
    setBudget(categoryId: number, month: Month, limitCents: number): void {
      db.prepare(
        `INSERT INTO budgets (category_id, month, limit_cents) VALUES (?, ?, ?)
         ON CONFLICT (category_id, month) DO UPDATE SET limit_cents = excluded.limit_cents`,
      ).run(categoryId, month, limitCents);
    },

    clearBudget(categoryId: number, month: Month): void {
      db.prepare('DELETE FROM budgets WHERE category_id = ? AND month = ?').run(categoryId, month);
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
           FROM categories c WHERE c.kind = 'expense'
           ORDER BY c.name COLLATE NOCASE`,
        )
        .all(monthStart(month), monthEnd(month), month) as Array<{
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
           WHERE b.month = ? AND c.kind = 'expense' AND c.archived = 0`,
        )
        .run(month, prevMonth(month)).changes;
    },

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

export type Repo = ReturnType<typeof createRepo>;
