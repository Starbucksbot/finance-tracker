import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { loadMigrations, migrate, openDb } from '../src/db/index.js';
import { createAuthRepo, createRepo } from '../src/db/repo.js';

const NEW_TABLES = ['category_rules', 'challenges', 'import_batches', 'import_profiles', 'import_rows'];

const tables = (db: Database.Database): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
    .map((r) => r.name);
const columns = (db: Database.Database, table: string): string[] =>
  (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>).map((c) => c.name);

/** A version-8 database with a bit of everything in it. */
function v8(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, loadMigrations().slice(0, 8));
  expect(db.pragma('user_version', { simple: true })).toBe(8);
  db.prepare("INSERT INTO users (username, display_name, password_hash, currency, time_zone, must_change_password) VALUES ('me', 'Me', 'h', 'CAD', 'America/Toronto', 0), ('sam', 'Sam', 'h2', NULL, NULL, 1)").run();
  db.prepare(`INSERT INTO categories (user_id, name, kind, color, archived) VALUES
              (1, 'Groceries', 'expense', '#112233', 0),
              (1, 'Salary', 'income', '#445566', 0),
              (2, 'Rent', 'expense', '#7F77DD', 0),
              (1, 'Old hobby', 'expense', '#9A9A9A', 1)`).run();
  db.prepare(`INSERT INTO accounts (user_id, name, kind, opening_cents, apr_bp, interest_through)
              VALUES (1, 'Checking', 'checking', 10000, 0, '2026-01'),
                     (1, 'Rainy day', 'savings', 5000, 400, '2026-01'),
                     (2, 'Index fund', 'investment', 90000, 0, '2026-01')`).run();
  db.prepare(`INSERT INTO recurring (user_id, kind, amount_cents, category_id, cadence, day, next_date)
              VALUES (1, 'expense', 4500, 1, 'monthly', 3, '2027-01-03')`).run();
  db.prepare(`INSERT INTO entries (user_id, kind, date, amount_cents, category_id, account_id, to_account_id, note, recurring_id) VALUES
              (1, 'expense', '2026-02-03', 1250, 1, 1, NULL, 'milk', NULL),
              (1, 'income', '2026-02-01', 300000, 2, 1, NULL, '', NULL),
              (1, 'deposit', '2026-02-05', 2000, NULL, 2, NULL, '', NULL),
              (1, 'expense', '2026-12-03', 4500, 1, NULL, NULL, 'box', 1),
              (2, 'expense', '2026-02-01', 120000, 3, NULL, NULL, 'old', NULL),
              (2, 'adjust', '2026-02-10', -500, NULL, 3, NULL, '', NULL),
              (1, 'expense', '2026-03-09', 800, 4, NULL, NULL, 'paint', NULL)`).run();
  db.prepare("INSERT INTO goals (user_id, kind, account_id, name, target_cents, start_cents) VALUES (1, 'save', 2, 'Trip', 100000, 5000)").run();
  // Groceries: Feb and Apr set, March has no row. Rent (sam): one month. Old hobby (archived): Jan–Mar.
  db.prepare(`INSERT INTO budgets (category_id, month, limit_cents) VALUES
              (1, '2026-02', 40000), (1, '2026-04', 45000), (3, '2026-02', 130000),
              (4, '2026-01', 5000), (4, '2026-03', 6000)`).run();
  db.prepare("INSERT INTO checkins (user_id, date) VALUES (1, '2026-12-01')").run();
  db.prepare("INSERT INTO badges (user_id, code, earned_on) VALUES (1, 'under-budget-2026-02', '2026-03-01')").run();
  db.prepare("INSERT INTO household_goals (name, target_cents, created_by) VALUES ('House', 1000000, 1)").run();
  db.prepare('INSERT INTO household_members (goal_id, user_id, account_id) VALUES (1, 1, 2), (1, 2, 3)').run();
  db.prepare("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (1, 'https://fcm.googleapis.com/x', 'p', 'a')").run();
  db.prepare('INSERT INTO notify_settings (user_id, remind_hour) VALUES (1, 21)').run();
  db.prepare("INSERT INTO notify_log (user_id, key) VALUES (1, 'recap:2026-11')").run();
  db.prepare("INSERT INTO server_keys (name, value) VALUES ('vapid', '{}')").run();
  db.prepare("INSERT INTO sessions (sid, data, expires) VALUES ('s1', '{}', 9999999999999)").run();
  return db;
}

/** Every v8 column of every v8 table. */
const snapshot = (db: Database.Database) => ({
  users: db.prepare('SELECT id, username, display_name, password_hash, created_at, must_change_password, currency, time_zone FROM users ORDER BY id').all(),
  categories: db.prepare('SELECT id, user_id, name, kind, color, archived, created_at FROM categories ORDER BY id').all(),
  accounts: db.prepare('SELECT * FROM accounts ORDER BY id').all(),
  entries: db.prepare(`SELECT id, user_id, kind, date, amount_cents, category_id, account_id, to_account_id, note,
                              created_at, updated_at, recurring_id FROM entries ORDER BY id`).all(),
  goals: db.prepare('SELECT * FROM goals ORDER BY id').all(),
  // (migration 10 adds first_entry_id, NULL for rules made before it)
  recurring: db.prepare(`SELECT id, user_id, kind, amount_cents, category_id, account_id, note, cadence, day, next_date, paused, created_at
                         FROM recurring ORDER BY id`).all(),
  checkins: db.prepare('SELECT * FROM checkins').all(),
  badges: db.prepare('SELECT * FROM badges').all(),
  household_goals: db.prepare('SELECT * FROM household_goals').all(),
  household_members: db.prepare('SELECT * FROM household_members ORDER BY user_id').all(),
  push_subscriptions: db.prepare('SELECT * FROM push_subscriptions').all(),
  // (migration 11 adds due, 1 for choices saved before it)
  notify_settings: db.prepare('SELECT user_id, remind_hour, budget, goals, recap, recurring FROM notify_settings').all(),
  notify_log: db.prepare('SELECT * FROM notify_log').all(),
  server_keys: db.prepare('SELECT * FROM server_keys').all(),
  sessions: db.prepare('SELECT * FROM sessions').all(),
});
type BudgetRowDb = { category_id: number; month: string; limit_cents: number | null };
const budgetRows = (db: Database.Database) =>
  db.prepare('SELECT * FROM budgets ORDER BY category_id, month').all() as BudgetRowDb[];

function setup() {
  const db = v8();
  migrate(db);
  db.pragma('foreign_keys = ON');
  return db;
}

describe('migration 9', () => {
  it('a fresh database has every new table and column', () => {
    const db = openDb(':memory:');
    expect(loadMigrations().length).toBeGreaterThanOrEqual(9);
    expect(db.pragma('user_version', { simple: true })).toBe(loadMigrations().length);
    expect(tables(db)).toEqual(expect.arrayContaining([...NEW_TABLES, 'budgets']));
    expect(columns(db, 'categories')).toContain('rollover_from');
    expect(columns(db, 'entries')).toEqual(expect.arrayContaining(['split_id', 'import_hash', 'recurring_id']));
    expect(columns(db, 'users')).toContain('share_streak');
    const idx = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(idx).toEqual(expect.arrayContaining(['entries_split', 'entries_import_hash', 'entries_date', 'entries_recurring', 'entries_interest_once']));
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps every row of a version-8 database; new columns start empty/off', () => {
    const db = v8();
    const before = snapshot(db);
    const budgetsBefore = budgetRows(db);
    migrate(db);
    db.pragma('foreign_keys = ON');
    expect(db.pragma('user_version', { simple: true })).toBe(loadMigrations().length);
    expect(snapshot(db)).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) FROM recurring WHERE first_entry_id IS NOT NULL').pluck().get()).toBe(0);
    expect(before.entries).toHaveLength(7);
    expect(db.prepare('SELECT COUNT(*) AS n FROM categories WHERE rollover_from IS NOT NULL').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE split_id IS NOT NULL OR import_hash IS NOT NULL').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT share_streak FROM users').all()).toEqual([{ share_streak: 0 }, { share_streak: 0 }]);
    for (const t of NEW_TABLES) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get(), t).toEqual({ n: 0 });
    // every budgets row is kept as it was; past months version 8 had no limit in get a row ending it
    // (gaps and the month after a category's last row); the archived category's ends after its last one
    const ended = [
      { category_id: 1, month: '2026-03', limit_cents: null }, { category_id: 1, month: '2026-05', limit_cents: null },
      { category_id: 3, month: '2026-03', limit_cents: null },
      { category_id: 4, month: '2026-02', limit_cents: null }, { category_id: 4, month: '2026-04', limit_cents: null },
    ];
    expect(budgetRows(db)).toEqual([...budgetsBefore, ...ended]
      .sort((a, b) => (a.category_id - b.category_id) || (a.month < b.month ? -1 : 1)));
    expect(db.pragma('foreign_key_check')).toEqual([]);
    // still at most one interest entry per account per month
    db.prepare("INSERT INTO entries (user_id, kind, date, amount_cents, account_id) VALUES (1, 'interest', '2026-03-01', 17, 2)").run();
    expect(() => db.prepare("INSERT INTO entries (user_id, kind, date, amount_cents, account_id) VALUES (1, 'interest', '2026-03-09', 1, 2)").run()).toThrow(/UNIQUE/);
  });

  it('past months keep exactly their version-8 limits (none where there was no row)', () => {
    const db = setup();
    const me = createRepo(db, 1);
    const sam = createRepo(db, 2);
    const lim = (r: ReturnType<typeof createRepo>, m: string, name: string) =>
      r.budgetProgress(m).find((b) => b.name === name)?.limitCents ?? null;
    expect(lim(me, '2026-02', 'Groceries')).toBe(40000);
    expect(lim(me, '2026-04', 'Groceries')).toBe(45000);
    expect(lim(me, '2026-01', 'Groceries')).toBeNull();
    expect(lim(me, '2026-03', 'Groceries')).toBeNull(); // a gap: no limit, as in version 8
    expect(lim(me, '2026-09', 'Groceries')).toBeNull(); // long after the last row: no limit
    expect(lim(sam, '2026-02', 'Rent')).toBe(130000);
    expect(lim(sam, '2026-07', 'Rent')).toBeNull();
    // the archived category: its own months as before, nothing after its last one
    expect(lim(me, '2026-01', 'Old hobby')).toBe(5000);
    expect(lim(me, '2026-03', 'Old hobby')).toBe(6000);
    expect(lim(me, '2026-02', 'Old hobby')).toBeNull();
    expect(lim(me, '2026-04', 'Old hobby')).toBeNull();
    expect(me.budgetProgress('2026-05').some((b) => b.name === 'Old hobby')).toBe(false);
    // so no badges are handed out for months that had no limit
    // (only months that had a version-8 row: January and March for Old hobby, April for Groceries)
    expect(me.checkBadges('2026-12-22').filter((c) => c.startsWith('under-budget')).sort())
      .toEqual(['under-budget-2026-01', 'under-budget-2026-03', 'under-budget-2026-04']);
  });

  it("last month's limit (copied up to then) carries into this month and on", () => {
    const db = v8();
    const ym = (d: Date) => d.toISOString().slice(0, 7);
    const now = new Date();
    const last = ym(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
    const thisMonth = ym(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)));
    const later = ym(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 5, 1)));
    db.prepare('INSERT INTO budgets (category_id, month, limit_cents) VALUES (1, ?, 50000)').run(last);
    migrate(db);
    const me = createRepo(db, 1);
    const lim = (m: string) => me.budgetProgress(m).find((b) => b.name === 'Groceries')?.limitCents ?? null;
    expect([lim(last), lim(thisMonth), lim(later)]).toEqual([50000, 50000, 50000]);
  });

  it('openDb upgrades a version-8 file after saving a copy', async () => {
    const { mkdtempSync, rmSync, existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'fin-m9-'));
    try {
      const file = join(dir, 'finance.db');
      const old = new Database(file);
      migrate(old, loadMigrations().slice(0, 8));
      old.prepare("INSERT INTO users (username, display_name, password_hash) VALUES ('me', 'Me', 'h')").run();
      old.close();
      const db = openDb(file, { snapshotDir: dir, today: '2026-12-22' });
      expect(db.pragma('user_version', { simple: true })).toBe(loadMigrations().length);
      expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
      expect(existsSync(join(dir, `finance-pre-v${loadMigrations().length}-2026-12-22.db`))).toBe(true);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('migration 9 constraints', () => {
  it('budgets: NULL limit allowed, zero/negative not, one row per category and month', () => {
    const db = setup();
    db.prepare("INSERT INTO budgets (category_id, month, limit_cents) VALUES (1, '2026-06', NULL)").run();
    expect(() => db.prepare("INSERT INTO budgets (category_id, month, limit_cents) VALUES (1, '2026-07', 0)").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO budgets (category_id, month, limit_cents) VALUES (1, '2026-07', -5)").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO budgets (category_id, month, limit_cents) VALUES (1, '2026-6', 5)").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO budgets (category_id, month, limit_cents) VALUES (1, '2026-06', 5)").run()).toThrow(/UNIQUE|PRIMARY/);
    expect(() => db.prepare("INSERT INTO budgets (category_id, month, limit_cents) VALUES (999, '2026-06', 5)").run()).toThrow(/FOREIGN KEY/);
    // they go with their category
    db.prepare("INSERT INTO categories (user_id, name, kind) VALUES (1, 'Temp', 'expense')").run();
    const id = db.prepare("SELECT id FROM categories WHERE name = 'Temp'").pluck().get() as number;
    db.prepare("INSERT INTO budgets (category_id, month, limit_cents) VALUES (?, '2026-06', 5)").run(id);
    db.prepare('DELETE FROM categories WHERE id = ?').run(id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM budgets WHERE category_id = ?').get(id)).toEqual({ n: 0 });
  });

  it('categories.rollover_from is a month or NULL; users.share_streak is 0/1', () => {
    const db = setup();
    db.prepare("UPDATE categories SET rollover_from = '2026-12' WHERE id = 1").run();
    expect(() => db.prepare("UPDATE categories SET rollover_from = 'soon' WHERE id = 1").run()).toThrow(/CHECK/);
    db.prepare('UPDATE users SET share_streak = 1 WHERE id = 1').run();
    expect(() => db.prepare('UPDATE users SET share_streak = 2 WHERE id = 1').run()).toThrow(/CHECK/);
  });

  it('entries: split_id shared freely; import_hash unique per person only', () => {
    const db = setup();
    db.prepare("UPDATE entries SET split_id = 'abc' WHERE id IN (1, 4)").run();
    expect(db.prepare("SELECT COUNT(*) AS n FROM entries WHERE split_id = 'abc'").get()).toEqual({ n: 2 });
    expect(() => db.prepare("UPDATE entries SET split_id = '' WHERE id = 1").run()).toThrow(/CHECK/);
    db.prepare("UPDATE entries SET import_hash = 'h1' WHERE id = 1").run();
    expect(() => db.prepare("UPDATE entries SET import_hash = 'h1' WHERE id = 2").run()).toThrow(/UNIQUE/);
    db.prepare("UPDATE entries SET import_hash = 'h1' WHERE id = 5").run(); // another person: fine
    expect(() => db.prepare('UPDATE entries SET import_hash = ? WHERE id = 2').run('x'.repeat(129))).toThrow(/CHECK/);
  });

  it('category_rules: lowercase 1–60, unique per person, go with the category or person', () => {
    const db = setup();
    const ins = (user: number, pattern: string, cat: number) =>
      db.prepare('INSERT INTO category_rules (user_id, pattern, category_id) VALUES (?, ?, ?)').run(user, pattern, cat);
    ins(1, 'trader joes', 1);
    ins(2, 'trader joes', 3);
    expect(() => ins(1, 'trader joes', 4)).toThrow(/UNIQUE/);
    expect(() => ins(1, 'Trader Joes', 1)).toThrow(/CHECK/);
    expect(() => ins(1, '', 1)).toThrow(/CHECK/);
    expect(() => ins(1, 'x'.repeat(61), 1)).toThrow(/CHECK/);
    expect(() => ins(1, 'abc', 999)).toThrow(/FOREIGN KEY/);
    ins(1, 'paint shop', 4);
    db.prepare('DELETE FROM entries WHERE category_id = 4').run();
    db.prepare('DELETE FROM categories WHERE id = 4').run();
    expect(db.prepare('SELECT pattern FROM category_rules WHERE user_id = 1').all()).toEqual([{ pattern: 'trader joes' }]);
  });

  it('import profiles, batches and rows', () => {
    const db = setup();
    db.prepare("INSERT INTO import_profiles (user_id, signature, mapping) VALUES (1, 'date|description|amount', '{}')").run();
    expect(() => db.prepare("INSERT INTO import_profiles (user_id, signature, mapping) VALUES (1, 'date|description|amount', '{}')").run()).toThrow(/UNIQUE|PRIMARY/);
    db.prepare("INSERT INTO import_profiles (user_id, signature, mapping) VALUES (2, 'date|description|amount', '{}')").run();
    const batch = Number(db.prepare("INSERT INTO import_batches (user_id, file_name) VALUES (1, 'bank.csv')").run().lastInsertRowid);
    expect(db.prepare('SELECT status FROM import_batches').get()).toEqual({ status: 'preview' });
    expect(() => db.prepare("UPDATE import_batches SET status = 'open'").run()).toThrow(/CHECK/);
    expect(() => db.prepare('INSERT INTO import_batches (user_id, file_name) VALUES (1, ?)').run('x'.repeat(121))).toThrow(/CHECK/);
    const row = (cols: Record<string, unknown>) => db.prepare(
      `INSERT INTO import_rows (batch_id, row_no, date, amount_cents, kind, description, category_id, include, flag, error, hash)
       VALUES (@batch_id, @row_no, @date, @amount_cents, @kind, @description, @category_id, @include, @flag, @error, @hash)`,
    ).run({ batch_id: batch, row_no: 1, date: '2026-12-01', amount_cents: 500, kind: 'expense', description: 'SHOP', category_id: 1, include: 1, flag: null, error: null, hash: 'h', ...cols });
    row({});
    row({ row_no: 2, flag: 'duplicate', include: 0 });
    row({ row_no: 3, date: null, amount_cents: null, kind: null, category_id: null, flag: 'error', error: 'Not a date', include: 0, hash: null });
    const bad: Array<Record<string, unknown>> = [
      { row_no: 1 }, // same row twice
      { row_no: 0 },
      { row_no: 9, amount_cents: 0 },
      { row_no: 9, kind: 'transfer' },
      { row_no: 9, date: '2026-12' },
      { row_no: 9, flag: 'odd' },
      { row_no: 9, include: 2 },
      { row_no: 9, date: null }, // only an error row may lack a date
      { row_no: 9, flag: 'error', include: 1 }, // an error row is never included
      { row_no: 9, description: 'x'.repeat(201) },
      { row_no: 9, category_id: 999 },
      { row_no: 9, batch_id: 999 },
    ];
    for (const b of bad) expect(() => row(b), JSON.stringify(b)).toThrow();
    // a category going away leaves the row without one
    db.prepare("INSERT INTO categories (user_id, name, kind) VALUES (1, 'Temp', 'expense')").run();
    const temp = db.prepare("SELECT id FROM categories WHERE name = 'Temp'").pluck().get() as number;
    row({ row_no: 4, category_id: temp });
    db.prepare('DELETE FROM categories WHERE id = ?').run(temp);
    expect(db.prepare('SELECT category_id FROM import_rows WHERE row_no = 4').get()).toEqual({ category_id: null });
    db.prepare('DELETE FROM import_batches WHERE id = ?').run(batch);
    expect(db.prepare('SELECT COUNT(*) AS n FROM import_rows').get()).toEqual({ n: 0 });
  });

  it('challenges: kinds, targets, Monday week starts', () => {
    const db = setup();
    const ins = (cols: Record<string, unknown>) => db.prepare(
      `INSERT INTO challenges (user_id, kind, category_id, target, week_start)
       VALUES (@user_id, @kind, @category_id, @target, @week_start)`,
    ).run({ user_id: 1, kind: 'no_category', category_id: 1, target: null, week_start: '2026-12-21', ...cols });
    ins({});
    ins({ kind: 'under_amount', target: 5000 });
    ins({ kind: 'no_spend_days', category_id: null, target: 3 });
    ins({ kind: 'log_every_day', category_id: null, target: null });
    ins({ kind: 'log_every_day', category_id: null, target: 5, week_start: '2026-12-28' }); // a week across the year end
    expect(db.prepare("SELECT status FROM challenges WHERE id = 1").get()).toEqual({ status: 'active' });
    const bad: Array<Record<string, unknown>> = [
      { kind: 'spend_less' },
      { category_id: null }, // no_category needs one
      { target: 5 }, // no_category has no target
      { kind: 'under_amount', target: null },
      { kind: 'under_amount', target: 0 },
      { kind: 'under_amount', target: 10_000_001 },
      { kind: 'no_spend_days', category_id: null, target: null },
      { kind: 'no_spend_days', category_id: null, target: 8 },
      { kind: 'no_spend_days', target: 2 }, // with a category
      { kind: 'log_every_day', category_id: null, target: 0 },
      { week_start: '2026-12-22' }, // a Tuesday
      { week_start: '2026-12-21x' },
      { week_start: '2026-02-30' },
      { category_id: 999 },
      { user_id: 999 },
    ];
    for (const b of bad) expect(() => ins(b), JSON.stringify(b)).toThrow();
    expect(() => db.prepare("UPDATE challenges SET status = 'paused' WHERE id = 1").run()).toThrow(/CHECK/);
    db.prepare('DELETE FROM entries WHERE category_id = 1').run();
    db.prepare('DELETE FROM recurring WHERE category_id = 1').run();
    db.prepare('DELETE FROM categories WHERE id = 1').run();
    expect(db.prepare('SELECT kind FROM challenges ORDER BY id').all()).toEqual([{ kind: 'no_spend_days' }, { kind: 'log_every_day' }, { kind: 'log_every_day' }]);
  });

  it('deleting a person removes all of their new rows and nobody else\'s', () => {
    const db = openDb(':memory:');
    const auth = createAuthRepo(db);
    const mk = (u: string): number => {
      const r = auth.createUser({ username: u, displayName: u, passwordHash: 'h' });
      if (!r.ok) throw new Error('dup');
      return r.id;
    };
    const me = mk('me');
    const sam = mk('sam');
    const fill = (u: number) => {
      const cat = db.prepare("SELECT id FROM categories WHERE user_id = ? AND kind = 'expense' LIMIT 1").pluck().get(u) as number;
      db.prepare("INSERT INTO budgets (category_id, month, limit_cents) VALUES (?, '2026-12', NULL)").run(cat);
      db.prepare("INSERT INTO category_rules (user_id, pattern, category_id) VALUES (?, 'shop', ?)").run(u, cat);
      db.prepare("INSERT INTO import_profiles (user_id, signature, mapping) VALUES (?, 'sig', '{}')").run(u);
      const b = Number(db.prepare('INSERT INTO import_batches (user_id) VALUES (?)').run(u).lastInsertRowid);
      db.prepare("INSERT INTO import_rows (batch_id, row_no, date, amount_cents, kind, hash) VALUES (?, 1, '2026-12-01', 5, 'expense', 'h')").run(b);
      db.prepare("INSERT INTO challenges (user_id, kind, target, week_start) VALUES (?, 'no_spend_days', 2, '2026-12-21')").run(u);
      db.prepare("INSERT INTO entries (user_id, kind, date, amount_cents, category_id, split_id, import_hash) VALUES (?, 'expense', '2026-12-01', 5, ?, 's', 'h')").run(u, cat);
    };
    fill(me);
    fill(sam);
    expect(auth.deleteUser(me)).toBe(true);
    for (const t of ['category_rules', 'import_profiles', 'import_batches', 'challenges', 'entries', 'categories']) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = ?`).get(me), t).toEqual({ n: 0 });
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = ?`).get(sam), t).not.toEqual({ n: 0 });
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM import_rows').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM budgets').get()).toEqual({ n: 1 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
});
