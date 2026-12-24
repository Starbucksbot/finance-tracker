/** Bank CSV import (src/csvimport.ts reads the file; src/routes/import.ts runs the flow). */
import type { Db } from './index.js';
import { isDate } from '../months.js';
import { amountOk, type Kind, type Uid } from './common.js';

export type ImportFlag = 'duplicate' | 'already_imported' | 'pending' | 'transfer' | 'error';
export type ImportStatus = 'preview' | 'done' | 'cancelled';

export interface ImportBatch {
  id: number;
  fileName: string;
  status: ImportStatus;
  /** 'YYYY-MM-DD HH:MM:SS' (UTC). */
  createdAt: string;
  /** The file's text while the preview is open; null once imported. */
  source: string | null;
  /** How the file was read (JSON; the import route validates it). */
  options: string;
}

/** One line of the file as the preview shows it. A row with flag 'error' has no date/amount/kind. */
export interface ImportRowRecord {
  rowNo: number;
  date: string | null;
  amountCents: number | null;
  kind: Kind | null;
  description: string;
  categoryId: number | null;
  /** The category the app picked (null: none); a different categoryId on import teaches a rule. */
  suggestedId: number | null;
  include: boolean;
  flag: ImportFlag | null;
  error: string | null;
  hash: string | null;
}

/** A row the person changed in the preview. */
export interface ImportEdit {
  rowNo: number;
  include: boolean;
  categoryId: number | null;
}

/** What the duplicate check compares rows against. */
export interface NearbyEntry {
  id: number;
  date: string;
  amountCents: number;
  kind: Kind;
  importHash: string | null;
}

export interface LearnedRule {
  /** Merchant key (lowercase, 1–60 characters). */
  pattern: string;
  categoryId: number;
}

export type ConfirmImportResult =
  | { ok: true; imported: number }
  | { ok: false; error: 'not_found' }
  | { ok: false; error: 'needs_category'; count: number }
  /** Ticked lines another import made entries for since this preview was read (now unticked). */
  | { ok: false; error: 'imported_meanwhile'; count: number };

/** At most this many imports waiting for review per person (older ones are dropped). */
export const MAX_OPEN_IMPORTS = 5;

interface ImportRowDb {
  rowNo: number;
  date: string | null;
  amountCents: number | null;
  kind: Kind | null;
  description: string;
  categoryId: number | null;
  suggestedId: number | null;
  include: number;
  flag: ImportFlag | null;
  error: string | null;
  hash: string | null;
}

const IMPORT_ROW_SELECT = `
  SELECT r.row_no AS rowNo, r.date, r.amount_cents AS amountCents, r.kind, r.description,
         r.category_id AS categoryId, r.suggested_id AS suggestedId, r.include, r.flag, r.error, r.hash
  FROM import_rows r JOIN import_batches b ON b.id = r.batch_id AND b.user_id = ?`;

/** Import methods of a person's repo. Every query is limited to `uid()`. */
export function importMethods(db: Db, uid: Uid) {
  /** The batch, if it's this person's and still in preview. */
  const openBatch = (id: number): boolean =>
    db.prepare("SELECT 1 FROM import_batches WHERE id = ? AND user_id = ? AND status = 'preview'").get(id, uid()) !== undefined;

  /**
   * Insert rows for a batch. A category that isn't this person's or not of the row's kind is
   * dropped (left for the person to pick), never stored. Money in may have an expense category:
   * it's then imported as a refund.
   */
  const insertRows = (batchId: number, rows: readonly ImportRowRecord[]): void => {
    const insert = db.prepare(
      `INSERT INTO import_rows (batch_id, row_no, date, amount_cents, kind, description, category_id, suggested_id,
                                include, flag, error, hash)
       VALUES (@batchId, @rowNo, @date, @amountCents, @kind, @description,
               (SELECT id FROM categories WHERE id = @categoryId AND user_id = @uid
                  AND (kind = @kind OR (@kind = 'income' AND kind = 'expense'))),
               (SELECT id FROM categories WHERE id = @suggestedId AND user_id = @uid AND kind = @kind),
               @include, @flag, @error, @hash)`,
    );
    for (const r of rows) {
      insert.run({
        batchId,
        uid: uid(),
        rowNo: r.rowNo,
        date: r.date,
        amountCents: r.amountCents,
        kind: r.kind,
        description: r.description,
        categoryId: r.categoryId,
        suggestedId: r.suggestedId,
        include: r.include && r.flag !== 'error' ? 1 : 0,
        flag: r.flag,
        error: r.error,
        hash: r.hash,
      });
    }
  };

  return {
    /** Drop this person's imports started before `cutoff` ('YYYY-MM-DD HH:MM:SS', UTC). (pruneImports does everyone's.) */
    clearOldImports(cutoff: string): number {
      return db.prepare('DELETE FROM import_batches WHERE user_id = ? AND created_at < ?').run(uid(), cutoff).changes;
    },

    /**
     * A new import waiting for review, with its rows (none yet when the columns still have to be
     * picked). Keeps at most MAX_OPEN_IMPORTS open per person by dropping the oldest.
     */
    createImportBatch(b: { fileName: string; source: string; options: string; createdAt: string }, rows: readonly ImportRowRecord[]): number {
      return db.transaction(() => {
        db.prepare(
          `DELETE FROM import_batches WHERE user_id = ? AND status = 'preview' AND id NOT IN (
             SELECT id FROM import_batches WHERE user_id = ? AND status = 'preview' ORDER BY created_at DESC, id DESC LIMIT ?)`,
        ).run(uid(), uid(), MAX_OPEN_IMPORTS - 1);
        const id = Number(db.prepare(
          'INSERT INTO import_batches (user_id, file_name, source, options, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(uid(), b.fileName, b.source, b.options, b.createdAt).lastInsertRowid);
        insertRows(id, rows);
        return id;
      })();
    },

    getImportBatch(id: number): ImportBatch | undefined {
      return db.prepare(
        `SELECT id, file_name AS fileName, status, created_at AS createdAt, source, options
         FROM import_batches WHERE id = ? AND user_id = ?`,
      ).get(id, uid()) as ImportBatch | undefined;
    },

    /** The batch's rows, newest date first (rows that couldn't be read first of all). */
    importRows(batchId: number): ImportRowRecord[] {
      return (db.prepare(`${IMPORT_ROW_SELECT} WHERE r.batch_id = ? ORDER BY r.date IS NOT NULL, r.date DESC, r.row_no`)
        .all(uid(), batchId) as ImportRowDb[]).map((r) => ({ ...r, include: r.include === 1 }));
    },

    /** Read the file again (other columns, date order or sign): new rows and options. False if not open. */
    replaceImportRows(batchId: number, options: string, rows: readonly ImportRowRecord[]): boolean {
      return db.transaction(() => {
        if (!openBatch(batchId)) return false;
        db.prepare('DELETE FROM import_rows WHERE batch_id = ?').run(batchId);
        db.prepare('UPDATE import_batches SET options = ? WHERE id = ? AND user_id = ?').run(options, batchId, uid());
        insertRows(batchId, rows);
        return true;
      })();
    },

    /**
     * Store the person's ticks and categories. All or nothing: false (nothing saved) if the
     * batch isn't open, a row isn't in it or can't be imported, or a category isn't theirs, is
     * hidden or is of the other kind.
     */
    saveImportEdits(batchId: number, edits: readonly ImportEdit[]): boolean {
      const save = db.transaction((): boolean => {
        if (!openBatch(batchId)) return false;
        const update = db.prepare(
          `UPDATE import_rows SET include = @include, category_id = @categoryId
           WHERE batch_id = @batchId AND row_no = @rowNo AND flag IS NOT 'error'
             AND (@categoryId IS NULL OR EXISTS (
               SELECT 1 FROM categories c
               WHERE c.id = @categoryId AND c.user_id = @uid
                 AND (c.kind = import_rows.kind OR (import_rows.kind = 'income' AND c.kind = 'expense'))
                 AND (c.archived = 0 OR c.id IS import_rows.category_id)))`,
        );
        for (const e of edits) {
          const changed = update.run({ batchId, rowNo: e.rowNo, include: e.include ? 1 : 0, categoryId: e.categoryId, uid: uid() }).changes;
          if (changed === 0) throw new ImportEditRefused();
        }
        return true;
      });
      try {
        return save();
      } catch (err) {
        if (err instanceof ImportEditRefused) return false;
        throw err;
      }
    },

    /** Which of these import hashes this person already has entries for. */
    importedHashes(hashes: readonly string[]): Set<string> {
      if (hashes.length === 0) return new Set();
      const rows = db.prepare(
        `SELECT import_hash AS h FROM entries
         WHERE user_id = ? AND import_hash IN (SELECT value FROM json_each(?))`,
      ).all(uid(), JSON.stringify(hashes)) as Array<{ h: string }>;
      return new Set(rows.map((r) => r.h));
    },

    /** Spending and income (a refund is money in) dated from `from` to `to` (inclusive), for the duplicate check. */
    entriesNear(from: string, to: string): NearbyEntry[] {
      return db.prepare(
        `SELECT id, date, amount_cents AS amountCents, CASE kind WHEN 'refund' THEN 'income' ELSE kind END AS kind,
                import_hash AS importHash FROM entries
         WHERE user_id = ? AND kind IN ('expense','income','refund') AND date >= ? AND date <= ?
         ORDER BY date, id`,
      ).all(uid(), from, to) as NearbyEntry[];
    },

    /** Learned merchant → category rules, for active categories only (with their kind). */
    categoryRules(): Array<LearnedRule & { kind: Kind }> {
      return db.prepare(
        `SELECT r.pattern, r.category_id AS categoryId, c.kind FROM category_rules r
         JOIN categories c ON c.id = r.category_id AND c.user_id = r.user_id
         WHERE r.user_id = ? AND c.archived = 0
         ORDER BY r.pattern`,
      ).all(uid()) as Array<LearnedRule & { kind: Kind }>;
    },

    /**
     * The person's recent notes with their category (most recent first, at most `limit`),
     * active categories only: an imported line whose merchant matches a past note gets that
     * note's category.
     */
    recentNotes(limit = 5000): Array<{ note: string; kind: Kind; categoryId: number }> {
      return db.prepare(
        `SELECT e.note, e.kind, e.category_id AS categoryId FROM entries e
         JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id
         WHERE e.user_id = ? AND e.kind IN ('expense','income') AND trim(e.note) <> '' AND c.archived = 0
         ORDER BY e.date DESC, e.id DESC LIMIT ?`,
      ).all(uid(), limit) as Array<{ note: string; kind: Kind; categoryId: number }>;
    },

    /** The saved column mapping for a bank's header (raw JSON; the caller validates it). */
    getImportProfile(signature: string): string | undefined {
      return (db.prepare('SELECT mapping FROM import_profiles WHERE user_id = ? AND signature = ?')
        .get(uid(), signature) as { mapping: string } | undefined)?.mapping;
    },

    /**
     * Import the ticked rows in one transaction: one entry each (note = description, import_hash
     * set, marked imported, no account, not repeating; money in with an expense category is a
     * refund), then save the learned rules and the bank's profile and
     * mark the batch done (its file text is dropped, the count kept in its options). A row the
     * person ticked although the preview showed it as imported before is entered again, without
     * a hash (the hash stays with the first copy). Refused, with nothing imported, when a ticked
     * row has no category, or when a ticked line was imported since the preview was read (another
     * open preview of the same file): those rows are then marked already imported and unticked.
     */
    confirmImport(
      batchId: number,
      learn: { rules: readonly LearnedRule[]; profile: { signature: string; mapping: string } | null; at: string },
    ): ConfirmImportResult {
      return db.transaction((): ConfirmImportResult => {
        if (!openBatch(batchId)) return { ok: false, error: 'not_found' };
        const rows = db.prepare(
          `SELECT row_no AS rowNo, date, amount_cents AS amountCents, kind, description, category_id AS categoryId, hash, flag
           FROM import_rows WHERE batch_id = ? AND include = 1 AND flag IS NOT 'error' ORDER BY date, row_no`,
        ).all(batchId) as Array<{ rowNo: number; date: string; amountCents: number; kind: Kind; description: string; categoryId: number | null; hash: string | null; flag: ImportFlag | null }>;
        const exists = db.prepare('SELECT 1 FROM entries WHERE user_id = ? AND import_hash = ?');
        const meanwhile = rows.filter((r) => r.hash !== null && r.flag !== 'already_imported' && exists.get(uid(), r.hash) !== undefined);
        if (meanwhile.length > 0) {
          const mark = db.prepare(
            "UPDATE import_rows SET flag = 'already_imported', include = 0 WHERE batch_id = ? AND row_no = ?",
          );
          for (const r of meanwhile) mark.run(batchId, r.rowNo);
          return { ok: false, error: 'imported_meanwhile', count: meanwhile.length };
        }
        const missing = rows.filter((r) => r.categoryId === null).length;
        if (missing > 0) return { ok: false, error: 'needs_category', count: missing };
        const insert = db.prepare(
          `INSERT INTO entries (user_id, kind, date, amount_cents, category_id, account_id, note, recurring_id, import_hash, imported)
           SELECT @uid, CASE WHEN c.kind = 'expense' AND @kind = 'income' THEN 'refund' ELSE c.kind END,
                  @date, @amount, c.id, NULL, @note, NULL, @hash, 1 FROM categories c
           WHERE c.id = @categoryId AND c.user_id = @uid AND (c.kind = @kind OR (@kind = 'income' AND c.kind = 'expense'))`,
        );
        let imported = 0;
        for (const r of rows) {
          if (!isDate(r.date) || !amountOk(r.amountCents) || r.description.length > 200) throw new Error('bad import row');
          const hash = r.hash !== null && exists.get(uid(), r.hash) === undefined ? r.hash : null;
          const ok = insert.run({
            uid: uid(), kind: r.kind, date: r.date, amount: r.amountCents, note: r.description, hash, categoryId: r.categoryId,
          }).changes;
          if (ok !== 1) throw new Error('import category not found for this account');
          imported++;
        }
        const rule = db.prepare(
          `INSERT INTO category_rules (user_id, pattern, category_id)
           SELECT ?, ?, id FROM categories WHERE id = ? AND user_id = ?
           ON CONFLICT (user_id, pattern) DO UPDATE SET category_id = excluded.category_id`,
        );
        for (const r of learn.rules) {
          if (r.pattern.length >= 1 && r.pattern.length <= 60 && r.pattern === r.pattern.toLowerCase()) {
            rule.run(uid(), r.pattern, r.categoryId, uid());
          }
        }
        if (learn.profile) {
          db.prepare(
            `INSERT INTO import_profiles (user_id, signature, mapping, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (user_id, signature) DO UPDATE SET mapping = excluded.mapping, updated_at = excluded.updated_at`,
          ).run(uid(), learn.profile.signature, learn.profile.mapping, learn.at);
        }
        db.prepare(
          `UPDATE import_batches SET status = 'done', source = NULL, options = json_set(options, '$.imported', ?)
           WHERE id = ? AND user_id = ?`,
        ).run(imported, batchId, uid());
        // the file's lines (the unticked ones too) aren't needed once imported: only the count is kept
        db.prepare('DELETE FROM import_rows WHERE batch_id = ?').run(batchId);
        return { ok: true, imported };
      })();
    },

    /** Cancel an import that's still in preview (its rows go with it). */
    deleteImportBatch(id: number): boolean {
      return db.prepare("DELETE FROM import_batches WHERE id = ? AND user_id = ? AND status = 'preview'").run(id, uid()).changes > 0;
    },
  };
}

/** saveImportEdits: an edit the database refused (rolls the whole save back). */
class ImportEditRefused extends Error {}
