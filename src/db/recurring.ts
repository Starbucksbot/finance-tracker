/** Repeating rules (migration 8): spending, income or deposits on a schedule, posted lazily. */
import type { Db } from './index.js';
import { isDate } from '../months.js';
import { CADENCES, catchUp, dueDates, type Cadence, type PostResult } from '../recurring.js';
import { amountOk, ownCategoryKind, type Kind, type Uid } from './common.js';
import { isSaving, type AccountKind, type MoveResult } from './accounts.js';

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
  /** Deposit rules: the account is hidden (the rule is paused and can't resume until it's shown again). */
  accountArchived: boolean;
}
type RuleRow = Omit<RecurringRule, 'paused' | 'accountArchived'> & { paused: number; accountArchived: number };

export interface NewRecurring {
  kind: RecurringKind;
  amountCents: number;
  categoryId?: number | null;
  accountId?: number | null;
  note: string;
  cadence: Cadence;
  day: number;
  nextDate: string;
  /**
   * The entry the person just saved by hand that this rule repeats (its first occurrence),
   * remembered on the rule (recurring.first_entry_id) in the same transaction, so the Home daily
   * amount sets it aside like the rule's later repeats. The entry itself stays typed in (it
   * counts for the streak). Ignored unless it's this person's unlinked entry of the rule's kind
   * and category.
   */
  firstEntryId?: number;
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

/** An entry a repeating rule made (Bills calendar: what was actually posted). */
export interface PostedRepeat {
  id: number;
  date: string;
  kind: RecurringKind;
  amountCents: number;
  categoryId: number | null;
  categoryName: string | null;
  accountName: string | null;
  note: string;
}

/** Repeating-rule methods of a person's repo. Deposits go through `recordDeposit` (the money part). */
export function recurringMethods(
  db: Db,
  uid: Uid,
  money: { recordDeposit: (input: { accountId: number; amountCents: number; date: string; note?: string }, today: string) => MoveResult },
) {
  const ownCategoryKindOf = (id: number) => ownCategoryKind(db, uid(), id);
  // ---- repeating rules ----
  const RULE_SELECT = `
    SELECT r.id, r.kind, r.amount_cents AS amountCents, r.category_id AS categoryId, c.name AS categoryName,
           c.color AS categoryColor, r.account_id AS accountId, a.name AS accountName, r.note, r.cadence, r.day,
           r.next_date AS nextDate, r.paused, COALESCE(a.archived, 0) AS accountArchived
    FROM recurring r
    LEFT JOIN categories c ON c.id = r.category_id AND c.user_id = r.user_id
    LEFT JOIN accounts a ON a.id = r.account_id AND a.user_id = r.user_id`;
  const toRule = (r: RuleRow): RecurringRule => ({ ...r, paused: r.paused === 1, accountArchived: r.accountArchived === 1 });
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

  return {
    /** Entries repeating rules made dated `date` (for the opt-in daily digest). */
    recurringPostedOn(date: string): Array<{ amountCents: number; name: string }> {
      return db.prepare(
        `SELECT e.amount_cents AS amountCents, COALESCE(c.name, a.name, '') AS name FROM entries e
         LEFT JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id
         LEFT JOIN accounts a ON a.id = e.account_id AND a.user_id = e.user_id
         WHERE e.user_id = ? AND e.recurring_id IS NOT NULL AND e.date = ? ORDER BY e.id`,
      ).all(uid(), date) as Array<{ amountCents: number; name: string }>;
    },

    /** Entries repeating rules made from `from` to `to` (inclusive), by date (Bills calendar). */
    recurringPostedBetween(from: string, to: string): PostedRepeat[] {
      return db.prepare(
        `SELECT e.id, e.date, e.kind, e.amount_cents AS amountCents, e.category_id AS categoryId,
                c.name AS categoryName, a.name AS accountName, e.note
         FROM entries e
         LEFT JOIN categories c ON c.id = e.category_id AND c.user_id = e.user_id
         LEFT JOIN accounts a ON a.id = e.account_id AND a.user_id = e.user_id
         WHERE e.user_id = ? AND e.recurring_id IS NOT NULL AND e.kind IN ('expense','income','deposit')
           AND e.date >= ? AND e.date <= ?
         ORDER BY e.date, e.id`,
      ).all(uid(), from, to) as PostedRepeat[];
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
        const id = Number(info.lastInsertRowid);
        if (input.firstEntryId !== undefined) {
          // only this person's own hand-entered entry of the rule's kind and category
          db.prepare(
            `UPDATE recurring SET first_entry_id = (
               SELECT e.id FROM entries e
               WHERE e.id = ? AND e.user_id = ? AND e.recurring_id IS NULL AND e.kind = ? AND e.category_id IS ?)
             WHERE id = ? AND user_id = ?`,
          ).run(input.firstEntryId, uid(), input.kind, categoryId, id, uid());
        }
        return { ok: true, id };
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
        // a deposit into a hidden account can't resume until the account is shown again
        if (!paused && !targetOk(r.kind, r.categoryId, r.accountId, r.categoryId)) return false;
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
            let posted = 0;
            for (const date of dates) {
              if (r.kind === 'deposit') {
                const d = money.recordDeposit({ accountId: r.accountId ?? 0, amountCents: r.amountCents, date, note: r.note }, today);
                if (!d.ok) {
                  // The account was hidden (or isn't a savings account any more): pause the rule
                  // at this date instead of dropping it, so /recurring shows it as paused and
                  // nothing is skipped for good. What was posted before this date stays.
                  result.skipped.push({ ruleId: r.id, date, error: d.error });
                  db.prepare('UPDATE recurring SET paused = 1, next_date = ? WHERE id = ? AND user_id = ?').run(date, r.id, uid());
                  result.posted += posted;
                  return;
                }
                db.prepare('UPDATE entries SET recurring_id = ? WHERE id = ? AND user_id = ?').run(r.id, d.id, uid());
              } else {
                if (r.categoryId === null || ownCategoryKindOf(r.categoryId) !== r.kind) {
                  result.skipped.push({ ruleId: r.id, date, error: 'not_found' });
                  continue;
                }
                db.prepare(
                  `INSERT INTO entries (user_id, kind, date, amount_cents, category_id, note, recurring_id)
                   VALUES (?, ?, ?, ?, ?, ?, ?)`,
                ).run(uid(), r.kind, date, r.amountCents, r.categoryId, r.note, r.id);
              }
              posted++;
            }
            result.posted += posted;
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
