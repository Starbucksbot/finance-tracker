/**
 * Spending, income and refunds: add, edit, split, delete with Undo, search, favourites, totals,
 * the 12-month series, the CSV export rows and the year in review.
 */
import { randomBytes } from 'node:crypto';
import type { Db } from './index.js';
import { isDate, lastMonths, monthEnd, monthRange, monthStart, nextDay, type Month } from '../months.js';
import type { YearMonth } from '../habits.js';
import { LOGGED, NET_SPENT, SPEND_OR_INCOME, amountOk, ownCategoryKind, type EntryKind, type Kind, type Uid } from './common.js';
import { isCash, type AccountKind, type ActivityKind } from './accounts.js';

/** One day's totals for Home's chart (see `dailyTotals`). */
export interface DayTotals {
  date: string;
  inCents: number;
  /** Spending less refunds (can be below zero on a day with only a refund). */
  outCents: number;
  /** The part of the day's spending that was repeating bills. */
  billCents: number;
}

export interface Entry {
  id: number;
  date: string;
  amountCents: number;
  categoryId: number;
  note: string;
  categoryName: string;
  /** The entry's kind (a refund has an expense category). */
  categoryKind: EntryKind;
  categoryColor: string;
  /** The repeating rule that posted it, or null when the person entered it. */
  recurringId: number | null;
  /** Shared by the parts of one split (one purchase over several categories); null otherwise. */
  splitId: string | null;
  /** The card it was paid with (or refunded to), or another account it's tied to; null = none. */
  accountId: number | null;
  accountName: string | null;
}

export interface NewEntry {
  date: string;
  amountCents: number;
  categoryId: number;
  note: string;
  /** 'refund' with an expense category; otherwise the category's own kind (the default). */
  kind?: EntryKind;
  /**
   * Where the money came from (expense: a cash account or a card) or went (income: a cash
   * account). null = not tied to an account. On update, leaving it out keeps the current one.
   */
  accountId?: number | null;
}

/**
 * A deleted entry, exactly as it was (for Undo): spending, income or a refund (with its
 * category), or money added to / taken out of a savings account (no category).
 */
export interface UndoEntry {
  id: number;
  kind: EntryKind | 'deposit' | 'withdrawal';
  date: string;
  amountCents: number;
  categoryId: number | null;
  accountId: number | null;
  note: string;
  recurringId: number | null;
  /** The split it was part of (left out by Undo tokens made before splits existed). */
  splitId?: string | null;
  /** Made by a bank import (left out by older tokens). */
  imported?: boolean;
}

/** 2–6 parts of one purchase, same date and note, one category each (all of one kind). */
export interface NewSplit {
  date: string;
  note: string;
  /** The card all the parts were paid with (null/left out = none). */
  accountId?: number | null;
  parts: Array<{ categoryId: number; amountCents: number }>;
}

export const MIN_SPLIT_PARTS = 2;
export const MAX_SPLIT_PARTS = 6;
const SPLIT_ID = /^[A-Za-z0-9_-]{16,64}$/;

/** Search and filters on the Entries page. Empty text / null / [] = no filter on that. */
export interface EntrySearch {
  text: string;
  kind: EntryKind | null;
  categoryIds: number[];
  minCents: number | null;
  maxCents: number | null;
  /** Inclusive 'YYYY-MM-DD' bounds. */
  from: string | null;
  to: string | null;
}

export interface SearchSummary {
  count: number;
  /** Spending less refunds. */
  spentCents: number;
  incomeCents: number;
}

/** A LIKE pattern matching `text` anywhere, with % _ and \ taken literally (ESCAPE '\'). */
export const likeContains = (text: string): string => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * The search filters, all bound as parameters (@uid, @kind, …): a filter left at NULL matches
 * everything. Categories come as a JSON array of ids (json_each), the text as a LIKE pattern.
 */
const SEARCH_WHERE = `
  WHERE e.user_id = @uid AND e.kind IN ('expense','income','refund')
    AND (@kind IS NULL OR e.kind = @kind)
    AND (@cats IS NULL OR e.category_id IN (SELECT value FROM json_each(@cats)))
    AND (@min IS NULL OR e.amount_cents >= @min)
    AND (@max IS NULL OR e.amount_cents <= @max)
    AND (@dfrom IS NULL OR e.date >= @dfrom)
    AND (@dto IS NULL OR e.date <= @dto)
    AND (@like IS NULL OR e.note LIKE @like ESCAPE '\\' OR c.name LIKE @like ESCAPE '\\')`;

/**
 * Spending less refunds per category per month from ? to ? (dates, the end exclusive), each
 * floored at 0. This is the window budgets use (readBudgetMonths): a refund lowers its own
 * category's spending in its own month, never below zero, so returning last month's TV doesn't
 * lower this month's groceries, and refund money beyond what that category spent that month is
 * dropped (it is never income). Every whole-month or longer spending total sums these rows.
 * Binds: user id, from, to.
 */
const CATEGORY_MONTH_SPENT = `
  SELECT e.category_id AS categoryId, substr(e.date, 1, 7) AS month, MAX(0, SUM(${NET_SPENT})) AS cents
  FROM entries e WHERE e.user_id = ? AND e.kind IN ('expense','refund') AND e.date >= ? AND e.date < ?
  GROUP BY e.category_id, substr(e.date, 1, 7)`;

/** A combo the person enters often (one tap fills the form). */
export interface Favorite {
  kind: EntryKind;
  categoryId: number;
  categoryName: string;
  amountCents: number;
  note: string;
  /** The card it's most often paid with (open, still the person's own; never for income), or null. */
  accountId: number | null;
  uses: number;
}

/** A recent note and the category it was last used with, per type. */
export interface NoteMemory {
  note: string;
  expense: number | null;
  income: number | null;
}

/** One row of the CSV export (any kind of entry). */

export interface ExportRow {
  date: string;
  kind: ActivityKind;
  amountCents: number;
  note: string;
  /** '' when the entry has no category. */
  categoryName: string;
  /** '' when the entry isn't on an account. */
  accountName: string;
  toAccountName: string;
  accountKind: AccountKind | '';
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

interface EntryRow {
  id: number;
  date: string;
  amount_cents: number;
  category_id: number;
  note: string;
  category_name: string;
  category_kind: EntryKind;
  category_color: string;
  recurring_id: number | null;
  split_id: string | null;
  account_id: number | null;
  account_name: string | null;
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
  splitId: r.split_id,
  accountId: r.account_id,
  accountName: r.account_name,
});

/**
 * Spending and income rows. Whose entry it is and what kind it is are read from the entry
 * itself (one rule everywhere); the category is joined only for its name and colour.
 */
const ENTRY_SELECT = `
  SELECT e.id, e.date, e.amount_cents, e.category_id, e.note, e.recurring_id, e.split_id,
         c.name AS category_name, e.kind AS category_kind, c.color AS category_color,
         e.account_id, (SELECT ea.name FROM accounts ea WHERE ea.id = e.account_id AND ea.user_id = e.user_id) AS account_name
  FROM entries e JOIN categories c ON c.id = e.category_id`;

/** Entry methods of a person's repo. */
export function entryMethods(db: Db, uid: Uid) {
  const ownCategoryKindOf = (id: number) => ownCategoryKind(db, uid(), id);
  /**
   * Can this account take spending or income? null (no account) always can. Spending comes from
   * cash or a card; income only goes into cash. An archived account only if the entry already
   * had it (`keepId`), so old entries stay editable.
   */
  const accountTakes = (accountId: number | null, kind: EntryKind, keepId: number | null = null): boolean => {
    if (accountId === null) return true;
    const a = db.prepare('SELECT kind, archived FROM accounts WHERE id = ? AND user_id = ?')
      .get(accountId, uid()) as { kind: AccountKind; archived: number } | undefined;
    if (!a || (a.archived === 1 && accountId !== keepId)) return false;
    return isCash(a.kind) || (a.kind === 'card' && kind !== 'income');
  };
  /** The entry kind for a category: its own kind, or 'refund' (only with an expense category). Undefined if not allowed. */
  const entryKindFor = (categoryId: number, want: EntryKind | undefined): EntryKind | undefined => {
    const cat = ownCategoryKindOf(categoryId);
    if (!cat) return undefined;
    if (want === undefined || want === cat) return cat;
    return want === 'refund' && cat === 'expense' ? 'refund' : undefined;
  };
  const searchParams = (f: EntrySearch): Record<string, unknown> => ({
    uid: uid(),
    kind: f.kind,
    cats: f.categoryIds.length ? JSON.stringify(f.categoryIds) : null,
    min: f.minCents,
    max: f.maxCents,
    dfrom: f.from,
    dto: f.to,
    like: f.text ? likeContains(f.text) : null,
  });

  return {
    // ---- entries ----
    /**
     * Spending or income. Throws if the category or account isn't this person's, or the account
     * can't take it (routes check first; this is the backstop).
     */
    createEntry(e: NewEntry): number {
      return db.transaction(() => {
        const kind = entryKindFor(e.categoryId, e.kind);
        const accountId = e.accountId ?? null;
        if (!kind || !accountTakes(accountId, kind)) throw new Error('category or account not found for this account');
        return Number(
          db.prepare(
            `INSERT INTO entries (user_id, kind, date, amount_cents, category_id, account_id, note)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(uid(), kind, e.date, e.amountCents, e.categoryId, accountId, e.note).lastInsertRowid,
        );
      })();
    },

    getEntry(id: number): Entry | undefined {
      const r = db.prepare(`${ENTRY_SELECT} WHERE e.id = ? AND e.user_id = ?`).get(id, uid()) as EntryRow | undefined;
      return r && toEntry(r);
    },

    /**
     * One purchase over several categories: one entry per part, same date and note, sharing a
     * new random split_id, in one transaction. Throws on anything the route should have caught
     * (2–6 parts, amounts, all categories this person's and of one kind).
     */
    createSplit(s: NewSplit): { splitId: string; ids: number[] } {
      if (s.parts.length < MIN_SPLIT_PARTS || s.parts.length > MAX_SPLIT_PARTS) throw new Error('a split has 2 to 6 parts');
      if (!isDate(s.date) || s.note.length > 200 || !s.parts.every((p) => amountOk(p.amountCents))) throw new Error('invalid split');
      const splitId = randomBytes(12).toString('base64url');
      const accountId = s.accountId ?? null;
      return db.transaction(() => {
        const kinds = new Set(s.parts.map((p) => ownCategoryKindOf(p.categoryId)));
        const [kind] = [...kinds];
        if (kinds.size !== 1 || !kind) throw new Error('split categories not found or of mixed kinds');
        if (!accountTakes(accountId, kind)) throw new Error('account not found or can\'t take this');
        const insert = db.prepare(
          `INSERT INTO entries (user_id, kind, date, amount_cents, category_id, account_id, note, split_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const ids = s.parts.map((p) => Number(insert.run(uid(), kind, s.date, p.amountCents, p.categoryId, accountId, s.note, splitId).lastInsertRowid));
        return { splitId, ids };
      })();
    },

    /** The parts of a split still there, and what they add up to (undefined: none of this person's). */
    splitTotal(splitId: string): { parts: number; totalCents: number } | undefined {
      const r = db.prepare(
        `SELECT COUNT(*) AS parts, COALESCE(SUM(amount_cents), 0) AS totalCents FROM entries
         WHERE user_id = ? AND split_id = ? AND kind IN ('expense','income')`,
      ).get(uid(), splitId) as { parts: number; totalCents: number };
      return r.parts > 0 ? r : undefined;
    },

    /** Entries matching the search, newest first; `limit` from `offset`. */
    searchEntries(f: EntrySearch, limit: number, offset = 0): Entry[] {
      return (db.prepare(`${ENTRY_SELECT} ${SEARCH_WHERE} ORDER BY e.date DESC, e.id DESC LIMIT @limit OFFSET @offset`)
        .all({ ...searchParams(f), limit, offset }) as EntryRow[]).map(toEntry);
    },

    /** How many entries match, and their spending and income totals. */
    searchSummary(f: EntrySearch): SearchSummary {
      const rows = db.prepare(
        `SELECT e.kind AS kind, COUNT(*) AS n, COALESCE(SUM(e.amount_cents), 0) AS cents
         FROM entries e JOIN categories c ON c.id = e.category_id ${SEARCH_WHERE} GROUP BY e.kind`,
      ).all(searchParams(f)) as Array<{ kind: EntryKind; n: number; cents: number }>;
      const of = (k: EntryKind): number => rows.find((r) => r.kind === k)?.cents ?? 0;
      return {
        count: rows.reduce((n, r) => n + r.n, 0),
        spentCents: of('expense') - of('refund'),
        incomeCents: of('income'),
      };
    },

    /**
     * Spending, income or a refund only; the kind follows the (new) category, or is `e.kind`
     * ('refund' with an expense category). False if not allowed.
     */
    updateEntry(id: number, e: NewEntry): boolean {
      return db.transaction(() => {
        const cur = db
          .prepare(`SELECT account_id AS accountId FROM entries e WHERE e.id = ? AND e.user_id = ? AND ${LOGGED}`)
          .get(id, uid()) as { accountId: number | null } | undefined;
        const kind = entryKindFor(e.categoryId, e.kind);
        if (!cur || !kind) return false;
        const accountId = e.accountId === undefined ? cur.accountId : e.accountId;
        if (!accountTakes(accountId, kind, cur.accountId)) return false;
        return db.prepare(
          `UPDATE entries SET date = ?, amount_cents = ?, category_id = ?, kind = ?, account_id = ?, note = ?,
             updated_at = datetime('now')
           WHERE id = ? AND user_id = ?`,
        ).run(e.date, e.amountCents, e.categoryId, kind, accountId, e.note, id, uid()).changes > 0;
      })();
    },

    /**
     * Delete a spending/income/refund entry and return everything needed to put it back
     * exactly (Undo). undefined if it isn't this person's spending, income or refund.
     */
    deleteEntryForUndo(id: number): UndoEntry | undefined {
      return db.transaction((): UndoEntry | undefined => {
        const r = db.prepare(
          `SELECT e.id, e.kind, e.date, e.amount_cents AS amountCents, e.category_id AS categoryId, e.account_id AS accountId,
                  e.note, e.recurring_id AS recurringId, e.split_id AS splitId, e.imported
           FROM entries e WHERE e.id = ? AND e.user_id = ? AND ${LOGGED}`,
        ).get(id, uid()) as (Omit<UndoEntry, 'imported'> & { imported: number }) | undefined;
        if (!r) return undefined;
        db.prepare('DELETE FROM entries WHERE id = ? AND user_id = ?').run(id, uid());
        return { ...r, imported: r.imported === 1 };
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
      if (e.kind !== 'expense' && e.kind !== 'income' && e.kind !== 'refund') return false;
      const kind = e.kind;
      const categoryId = e.categoryId;
      if (categoryId === null) return false;
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return false;
      const splitId = e.splitId ?? null;
      if (splitId !== null && !SPLIT_ID.test(splitId)) return false;
      return db.transaction((): boolean => {
        if (entryKindFor(categoryId, kind) !== kind) return false;
        if (!accountTakes(e.accountId, kind, e.accountId)) return false;
        // spend the token (once per person; pruned with the rest of notify_log)
        if (db.prepare('INSERT OR IGNORE INTO notify_log (user_id, key) VALUES (?, ?)').run(uid(), `undo:${nonce}`).changes === 0) {
          return false;
        }
        const ruleId = e.recurringId !== null
          && db.prepare('SELECT 1 FROM recurring WHERE id = ? AND user_id = ?').get(e.recurringId, uid())
          ? e.recurringId : null;
        const free = db.prepare('SELECT 1 FROM entries WHERE id = ?').get(e.id) === undefined;
        db.prepare(
          `INSERT INTO entries (id, user_id, kind, date, amount_cents, category_id, account_id, note, recurring_id, split_id, imported)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(free ? e.id : null, uid(), kind, e.date, e.amountCents, categoryId, e.accountId, e.note, ruleId, splitId, e.imported ? 1 : 0);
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
         WHERE e.user_id = ? AND ${LOGGED} AND e.recurring_id IS NULL AND e.date >= ?
         GROUP BY e.category_id`,
      ).all(uid(), since) as Array<{ id: number; n: number }>;
      return new Map(rows.map((r) => [r.id, r.n]));
    },

    /**
     * The person's most frequent (kind, category, amount, note) combos since `since`, used at
     * least `minUses` times, entered by hand, in active categories. Most used first. A combo is
     * one shortcut however it was paid; it carries the card ("Paid with") used most often for it
     * (on a tie, the latest), but only one the "Paid with" picker still offers: the person's own
     * open card, for spending or a refund. Anything else counts as cash or debit (null).
     */
    favorites(since: string, limit = 6, minUses = 3): Favorite[] {
      return db.prepare(
        `WITH u AS (
           SELECT e.id, e.kind, e.category_id, c.name, e.amount_cents, e.note, lower(trim(e.note)) AS nk, a.id AS acc
           FROM entries e JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id
           LEFT JOIN accounts a ON a.id = e.account_id AND a.user_id = e.user_id
             AND a.kind = 'card' AND a.archived = 0 AND e.kind <> 'income'
           WHERE e.user_id = ? AND ${LOGGED} AND e.recurring_id IS NULL AND e.split_id IS NULL
             AND e.date >= ? AND c.archived = 0
         ), g AS (
           SELECT kind, category_id, MAX(name) AS name, amount_cents, nk, MAX(note) AS note, COUNT(*) AS uses, MAX(id) AS last
           FROM u GROUP BY kind, category_id, amount_cents, nk HAVING COUNT(*) >= ?
         )
         SELECT g.kind, g.category_id AS categoryId, g.name AS categoryName, g.amount_cents AS amountCents, g.note,
                (SELECT u.acc FROM u WHERE u.kind = g.kind AND u.category_id = g.category_id
                   AND u.amount_cents = g.amount_cents AND u.nk = g.nk
                 GROUP BY u.acc ORDER BY COUNT(*) DESC, MAX(u.id) DESC LIMIT 1) AS accountId,
                g.uses
         FROM g ORDER BY g.uses DESC, g.last DESC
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
         WHERE e.user_id = ? AND ${SPEND_OR_INCOME} AND e.split_id IS NULL AND trim(e.note) <> ''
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
          .prepare(`${ENTRY_SELECT} WHERE e.user_id = ? AND ${LOGGED} AND e.date >= ? AND e.date < ? ORDER BY e.date DESC, e.id DESC`)
          .all(uid(), monthStart(month), monthEnd(month)) as EntryRow[]
      ).map(toEntry);
    },

    /** Inclusive month range, oldest first (for CSV export). */
    listEntriesBetween(from: Month, to: Month): Entry[] {
      return (
        db
          .prepare(`${ENTRY_SELECT} WHERE e.user_id = ? AND ${LOGGED} AND e.date >= ? AND e.date < ? ORDER BY e.date, e.id`)
          .all(uid(), monthStart(from), monthEnd(to)) as EntryRow[]
      ).map(toEntry);
    },

    /**
     * Every entry from `from` to `to` (inclusive months), oldest first, for the CSV export:
     * spending, income and refunds with their category, and money added to / taken out of
     * savings, interest, balance fixes, payments and transfers with their account.
     */
    exportEntriesBetween(from: Month, to: Month): ExportRow[] {
      return db.prepare(
        `SELECT e.date, e.kind, e.amount_cents AS amountCents, e.note, COALESCE(c.name, '') AS categoryName,
                COALESCE(a.name, '') AS accountName, COALESCE(t.name, '') AS toAccountName, COALESCE(a.kind, '') AS accountKind
         FROM entries e
         LEFT JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id
         LEFT JOIN accounts a ON a.id = e.account_id AND a.user_id = e.user_id
         LEFT JOIN accounts t ON t.id = e.to_account_id AND t.user_id = e.user_id
         WHERE e.user_id = ? AND e.date >= ? AND e.date < ?
         ORDER BY e.date, e.id`,
      ).all(uid(), monthStart(from), monthEnd(to)) as ExportRow[];
    },

    /** How many rows exportEntriesBetween gives. */
    countExportBetween(from: Month, to: Month): number {
      return db.prepare('SELECT COUNT(*) FROM entries WHERE user_id = ? AND date >= ? AND date < ?')
        .pluck().get(uid(), monthStart(from), monthEnd(to)) as number;
    },

    countEntriesBetween(from: Month, to: Month): number {
      const r = db
        .prepare(`SELECT COUNT(*) AS n FROM entries e WHERE e.user_id = ? AND ${LOGGED} AND e.date >= ? AND e.date < ?`)
        .get(uid(), monthStart(from), monthEnd(to)) as { n: number };
      return r.n;
    },

    // ---- totals ----
    /** Spent = spending less refunds, per category (each never below zero; CATEGORY_MONTH_SPENT). */
    monthTotals(month: Month): MonthTotals {
      const incomeCents = db
        .prepare(
          `SELECT COALESCE(SUM(e.amount_cents), 0) FROM entries e
           WHERE e.user_id = ? AND e.kind = 'income' AND e.date >= ? AND e.date < ?`,
        )
        .pluck().get(uid(), monthStart(month), monthEnd(month)) as number;
      const spentCents = db
        .prepare(`SELECT COALESCE(SUM(cents), 0) FROM (${CATEGORY_MONTH_SPENT})`)
        .pluck().get(uid(), monthStart(month), monthEnd(month)) as number;
      return { incomeCents, spentCents, netCents: incomeCents - spentCents };
    },

    /**
     * Each day of `month` with something entered: income, spending less refunds, and how much of
     * that spending was repeating bills (a rule's repeats and the entry it was set up from). For
     * Home's chart; days with nothing are left out.
     *
     * A day's out, per category, is how much that category's running month total (spending less
     * refunds from the 1st, floored at 0 each day) moved that day; the day's out sums those. So a
     * refund only takes off what its own category has spent so far this month (the same rule as
     * the daily amount in budgets.ts), the days of a month always add up to exactly monthTotals'
     * spent (the floors telescope to max(0, the category's month total)), and a day's out is
     * below zero only when a refund gives back something bought earlier in the same month.
     */
    dailyTotals(month: Month): DayTotals[] {
      const days = db
        .prepare(
          `SELECT e.date AS date,
                  SUM(CASE WHEN e.kind = 'income' THEN e.amount_cents ELSE 0 END) AS inCents,
                  0 AS outCents,
                  SUM(CASE WHEN e.kind = 'expense' AND (e.recurring_id IS NOT NULL OR e.id IN (
                        SELECT first_entry_id FROM recurring WHERE user_id = ? AND kind = 'expense' AND first_entry_id IS NOT NULL))
                      THEN e.amount_cents ELSE 0 END) AS billCents
           FROM entries e WHERE e.user_id = ? AND ${LOGGED} AND e.date >= ? AND e.date < ?
           GROUP BY e.date ORDER BY e.date`,
        )
        .all(uid(), uid(), monthStart(month), monthEnd(month)) as DayTotals[];
      const net = db
        .prepare(
          `SELECT e.category_id AS categoryId, e.date AS date, SUM(${NET_SPENT}) AS cents
           FROM entries e WHERE e.user_id = ? AND e.kind IN ('expense','refund') AND e.date >= ? AND e.date < ?
           GROUP BY e.category_id, e.date ORDER BY e.category_id, e.date`,
        )
        .all(uid(), monthStart(month), monthEnd(month)) as Array<{ categoryId: number; date: string; cents: number }>;
      const byDate = new Map(days.map((d) => [d.date, d]));
      let category: number | null = null;
      let running = 0; // this category's month total so far, before the floor
      for (const r of net) {
        if (r.categoryId !== category) { category = r.categoryId; running = 0; }
        const before = Math.max(0, running);
        running += r.cents;
        const day = byDate.get(r.date);
        if (day) day.outCents += Math.max(0, running) - before;
      }
      return days;
    },

    /** Biggest first. Only categories with spending (less refunds) above zero. */
    spendingByCategory(month: Month): CategorySpend[] {
      return db
        .prepare(
          `SELECT c.id AS categoryId, c.name, c.color, SUM(${NET_SPENT}) AS cents
           FROM entries e JOIN categories c ON c.id = e.category_id
           WHERE e.user_id = ? AND e.kind IN ('expense','refund') AND e.date >= ? AND e.date < ?
           GROUP BY c.id HAVING cents > 0 ORDER BY cents DESC, c.name COLLATE NOCASE`,
        )
        .all(uid(), monthStart(month), monthEnd(month)) as CategorySpend[];
    },

    /** Spending per month for the `n` months ending at `endMonth`; zero months included. */
    spendingSeries(endMonth: Month, n = 12): Array<{ month: Month; cents: number }> {
      const months = lastMonths(endMonth, n);
      const first = months[0] as Month;
      const rows = db
        .prepare(`SELECT month, SUM(cents) AS cents FROM (${CATEGORY_MONTH_SPENT}) GROUP BY month`)
        .all(uid(), monthStart(first), monthEnd(endMonth)) as Array<{ month: Month; cents: number }>;
      const byMonth = new Map(rows.map((r) => [r.month, r.cents]));
      return months.map((month) => ({ month, cents: byMonth.get(month) ?? 0 }));
    },

    // ---- year in review ----
    /** Every month of `year`: income, spending less refunds, saved (deposits − withdrawals) and entries logged. */
    yearMonths(year: number): YearMonth[] {
      const spent = db
        .prepare(`SELECT month, SUM(cents) AS cents FROM (${CATEGORY_MONTH_SPENT}) GROUP BY month`)
        .all(uid(), `${year}-01-01`, `${year + 1}-01-01`) as Array<{ month: Month; cents: number }>;
      const spentOf = new Map(spent.map((r) => [r.month, r.cents]));
      const rows = db.prepare(
        `SELECT substr(date, 1, 7) AS month, kind, SUM(amount_cents) AS cents, COUNT(*) AS n FROM entries
         WHERE user_id = ? AND kind IN ('expense','income','refund','deposit','withdrawal') AND date >= ? AND date < ?
         GROUP BY month, kind`,
      ).all(uid(), `${year}-01-01`, `${year + 1}-01-01`) as Array<{ month: Month; kind: string; cents: number; n: number }>;
      return monthRange(`${year}-01`, `${year}-12`).map((month) => {
        const of = (kind: string): { cents: number; n: number } => rows.find((r) => r.month === month && r.kind === kind) ?? { cents: 0, n: 0 };
        const exp = of('expense');
        const inc = of('income');
        const ref = of('refund');
        return {
          month,
          incomeCents: inc.cents,
          spentCents: spentOf.get(month) ?? 0,
          savedCents: of('deposit').cents - of('withdrawal').cents,
          entries: exp.n + inc.n + ref.n,
        };
      });
    },

    /**
     * Spending (less refunds) per category from `from` to `to` (dates, inclusive), biggest first.
     * Each month is floored at 0 on its own (CATEGORY_MONTH_SPENT), so these add up to yearMonths.
     */
    spendingByCategoryBetween(from: string, to: string, limit = 5): CategorySpend[] {
      return db.prepare(
        `SELECT c.id AS categoryId, c.name, c.color, SUM(s.cents) AS cents
         FROM (${CATEGORY_MONTH_SPENT}) s JOIN categories c ON c.id = s.categoryId AND c.user_id = ?
         GROUP BY c.id HAVING cents > 0 ORDER BY cents DESC, c.name COLLATE NOCASE LIMIT ?`,
      ).all(uid(), from, nextDay(to), uid(), limit) as CategorySpend[];
    },

    /** The biggest single expense from `from` to `to` (dates, inclusive); the latest on a tie. */
    biggestExpenseBetween(from: string, to: string): { date: string; amountCents: number; note: string; categoryName: string | null } | undefined {
      return db.prepare(
        `SELECT e.date, e.amount_cents AS amountCents, e.note, c.name AS categoryName FROM entries e
         LEFT JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id
         WHERE e.user_id = ? AND e.kind = 'expense' AND e.date >= ? AND e.date <= ?
         ORDER BY e.amount_cents DESC, e.date DESC, e.id DESC LIMIT 1`,
      ).get(uid(), from, to) as { date: string; amountCents: number; note: string; categoryName: string | null } | undefined;
    },
  };
}
