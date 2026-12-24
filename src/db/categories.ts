/** A person's categories: list, add, rename, recolour, archive, delete, and the starter set. */
import type { Db } from './index.js';
import type { Month } from '../months.js';
import { forgetBadges, isConstraint, ownCategoryKind, type Kind, type Uid } from './common.js';
import type { BudgetMethods } from './budgets.js';

export interface Category {
  id: number;
  name: string;
  kind: Kind;
  color: string;
  archived: boolean;
}

export type CategoryResult =
  | { ok: true; id: number }
  | { ok: false; error: 'duplicate' | 'not_found' };

export type DeleteCategoryResult = 'ok' | 'not_found' | 'has_entries';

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
export function seedCategoriesForUser(db: Db, userId: number): void {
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

/** Category methods of a person's repo. Archiving ends the category's budget through `budgets`. */
export function categoryMethods(db: Db, uid: Uid, budgets: Pick<BudgetMethods, 'endBudget'>) {
  const self = {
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
      const cur = self.getCategory(id);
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

    /**
     * Hide or show a category. Archiving with `endBudgetsFrom` also ends an expense category's
     * standing limit from that month on (it would otherwise carry forward for ever); earlier
     * months keep theirs. Restoring doesn't bring the limit back.
     */
    setArchived(id: number, archived: boolean, endBudgetsFrom?: Month): boolean {
      return db.transaction(() => {
        const ok = db.prepare('UPDATE categories SET archived = ? WHERE id = ? AND user_id = ?')
          .run(archived ? 1 : 0, id, uid()).changes > 0;
        if (ok && archived && endBudgetsFrom !== undefined && ownCategoryKind(db, uid(), id) === 'expense') budgets.endBudget(id, endBudgetsFrom);
        return ok;
      })();
    },

    /** Refuses when entries exist — archive instead. */
    deleteCategory(id: number): DeleteCategoryResult {
      if (!self.getCategory(id)) return 'not_found';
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
  };
  return self;
}
