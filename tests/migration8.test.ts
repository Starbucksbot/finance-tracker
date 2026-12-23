import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { loadMigrations, migrate, openDb } from '../src/db/index.js';
import { createAuthRepo } from '../src/db/repo.js';

const NEW_TABLES = [
  'badges', 'checkins', 'household_goals', 'household_members', 'notify_log', 'notify_settings',
  'push_subscriptions', 'recurring', 'server_keys',
];

const tables = (db: Database.Database): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
    .map((r) => r.name);

/** A version-7 database with a bit of everything in it. */
function v7(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, loadMigrations().slice(0, 7));
  expect(db.pragma('user_version', { simple: true })).toBe(7);
  db.prepare("INSERT INTO users (username, display_name, password_hash, currency, time_zone) VALUES ('me', 'Me', 'h', 'CAD', 'America/Toronto'), ('sam', 'Sam', 'h2', NULL, NULL)").run();
  db.prepare("INSERT INTO categories (user_id, name, kind, color) VALUES (1, 'Groceries', 'expense', '#112233'), (1, 'Salary', 'income', '#445566'), (2, 'Rent', 'expense', '#7F77DD')").run();
  db.prepare(`INSERT INTO accounts (user_id, name, kind, opening_cents, apr_bp, interest_through)
              VALUES (1, 'Checking', 'checking', 10000, 0, '2026-01'),
                     (1, 'Rainy day', 'savings', 5000, 400, '2026-01'),
                     (2, 'Index fund', 'investment', 90000, 0, '2026-01')`).run();
  db.prepare(`INSERT INTO entries (user_id, kind, date, amount_cents, category_id, account_id, to_account_id, note) VALUES
              (1, 'expense', '2026-02-03', 1250, 1, 1, NULL, 'milk'),
              (1, 'income', '2026-02-01', 300000, 2, 1, NULL, ''),
              (1, 'deposit', '2026-02-05', 2000, NULL, 2, NULL, ''),
              (2, 'expense', '2026-02-01', 120000, 3, NULL, NULL, 'old'),
              (2, 'adjust', '2026-02-10', -500, NULL, 3, NULL, '')`).run();
  db.prepare("INSERT INTO goals (user_id, kind, account_id, name, target_cents, start_cents) VALUES (1, 'save', 2, 'Trip', 100000, 5000)").run();
  db.prepare("INSERT INTO budgets (category_id, month, limit_cents) VALUES (1, '2026-02', 40000)").run();
  db.prepare("INSERT INTO sessions (sid, data, expires) VALUES ('s1', '{}', 9999999999999)").run();
  return db;
}

const snapshot = (db: Database.Database) => ({
  users: db.prepare('SELECT id, username, display_name, password_hash, currency, time_zone, must_change_password FROM users ORDER BY id').all(),
  categories: db.prepare('SELECT * FROM categories ORDER BY id').all(),
  accounts: db.prepare('SELECT * FROM accounts ORDER BY id').all(),
  entries: db.prepare('SELECT id, user_id, kind, date, amount_cents, category_id, account_id, to_account_id, note, created_at, updated_at FROM entries ORDER BY id').all(),
  goals: db.prepare('SELECT * FROM goals ORDER BY id').all(),
  budgets: db.prepare('SELECT * FROM budgets ORDER BY category_id, month').all(),
  sessions: db.prepare('SELECT * FROM sessions').all(),
});

describe('migration 8', () => {
  it('a fresh database reaches the latest version with every table migration 8 added', () => {
    const db = openDb(':memory:');
    expect(loadMigrations().length).toBeGreaterThanOrEqual(8);
    expect(db.pragma('user_version', { simple: true })).toBe(loadMigrations().length);
    expect(tables(db)).toEqual(expect.arrayContaining(NEW_TABLES));
    const cols = (db.prepare("SELECT name FROM pragma_table_info('entries')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('recurring_id');
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'entries_recurring'").get();
    expect(idx).toBeDefined();
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps every row of a version-7 database', () => {
    const db = v7();
    const before = snapshot(db);
    migrate(db, loadMigrations().slice(0, 8));
    db.pragma('foreign_keys = ON');
    expect(db.pragma('user_version', { simple: true })).toBe(8);
    expect(snapshot(db)).toEqual(before);
    expect(before.entries).toHaveLength(5);
    expect(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE recurring_id IS NOT NULL').get()).toEqual({ n: 0 });
    for (const t of NEW_TABLES) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    // still at most one interest entry per account per month
    db.prepare("INSERT INTO entries (user_id, kind, date, amount_cents, account_id) VALUES (1, 'interest', '2026-03-01', 17, 2)").run();
    expect(() => db.prepare("INSERT INTO entries (user_id, kind, date, amount_cents, account_id) VALUES (1, 'interest', '2026-03-09', 1, 2)").run()).toThrow(/UNIQUE/);
  });

  it('openDb upgrades a version-7 file after saving a copy', async () => {
    const { mkdtempSync, rmSync, existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'fin-m8-'));
    try {
      const file = join(dir, 'finance.db');
      const old = new Database(file);
      migrate(old, loadMigrations().slice(0, 7));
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

describe('migration 8 constraints', () => {
  function setup() {
    const db = v7();
    migrate(db);
    db.pragma('foreign_keys = ON');
    return db;
  }
  const insRecurring = (db: Database.Database, cols: Record<string, unknown>) => {
    const row = { user_id: 1, kind: 'expense', amount_cents: 1000, category_id: 1, account_id: null, cadence: 'monthly', day: 1, next_date: '2026-03-01', ...cols };
    return db.prepare(`INSERT INTO recurring (user_id, kind, amount_cents, category_id, account_id, cadence, day, next_date)
                       VALUES (@user_id, @kind, @amount_cents, @category_id, @account_id, @cadence, @day, @next_date)`).run(row);
  };

  it('recurring: kind ties to category/account, amounts, cadence and day ranges', () => {
    const db = setup();
    expect(insRecurring(db, {}).changes).toBe(1);
    expect(insRecurring(db, { kind: 'income', category_id: 2, cadence: 'weekly', day: 0 }).changes).toBe(1);
    expect(insRecurring(db, { kind: 'deposit', category_id: null, account_id: 2, cadence: 'biweekly', day: 6 }).changes).toBe(1);
    expect(insRecurring(db, { day: 31 }).changes).toBe(1);
    const bad: Array<Record<string, unknown>> = [
      { kind: 'transfer' },
      { kind: 'deposit' }, // has a category, no account
      { kind: 'deposit', category_id: null }, // no account
      { kind: 'expense', category_id: null, account_id: 2 },
      { account_id: 2 }, // expense with an account too
      { amount_cents: 0 },
      { amount_cents: 10_000_001 },
      { cadence: 'daily' },
      { day: 0 }, // monthly 1–31
      { day: 32 },
      { cadence: 'weekly', day: 7 },
      { cadence: 'biweekly', day: -1 },
      { next_date: '2026-3-1' },
      { category_id: 999 }, // FK
      { user_id: 999 }, // FK
    ];
    for (const b of bad) expect(() => insRecurring(db, b), JSON.stringify(b)).toThrow();
    expect(() => db.prepare('UPDATE recurring SET paused = 2 WHERE id = 1').run()).toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE recurring SET note = ? WHERE id = 1").run('x'.repeat(201))).toThrow(/CHECK/);
  });

  it('entries.recurring_id is set NULL when its rule is deleted; a category with a rule cannot be deleted', () => {
    const db = setup();
    const rid = Number(insRecurring(db, {}).lastInsertRowid);
    db.prepare('UPDATE entries SET recurring_id = ? WHERE id = 1').run(rid);
    expect(() => db.prepare('UPDATE entries SET recurring_id = 999 WHERE id = 1').run()).toThrow(/FOREIGN KEY/);
    expect(() => db.prepare('DELETE FROM categories WHERE id = 1').run()).toThrow(/FOREIGN KEY/);
    db.prepare('DELETE FROM recurring WHERE id = ?').run(rid);
    expect(db.prepare('SELECT recurring_id, amount_cents FROM entries WHERE id = 1').get()).toEqual({ recurring_id: null, amount_cents: 1250 });
    // a deposit rule goes with its account
    insRecurring(db, { kind: 'deposit', category_id: null, account_id: 3, user_id: 2 });
    db.prepare('DELETE FROM entries WHERE account_id = 3').run();
    db.prepare('DELETE FROM accounts WHERE id = 3').run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM recurring WHERE account_id = 3').get()).toEqual({ n: 0 });
  });

  it('checkins and badges: one per person per day/code, valid dates', () => {
    const db = setup();
    db.prepare("INSERT INTO checkins (user_id, date) VALUES (1, '2026-12-22')").run();
    expect(() => db.prepare("INSERT INTO checkins (user_id, date) VALUES (1, '2026-12-22')").run()).toThrow(/UNIQUE|PRIMARY/);
    expect(db.prepare("INSERT OR IGNORE INTO checkins (user_id, date) VALUES (1, '2026-12-22')").run().changes).toBe(0);
    db.prepare("INSERT INTO checkins (user_id, date) VALUES (2, '2026-12-22')").run();
    expect(() => db.prepare("INSERT INTO checkins (user_id, date) VALUES (1, 'today')").run()).toThrow(/CHECK/);
    db.prepare("INSERT INTO badges (user_id, code, earned_on) VALUES (1, 'streak-7', '2026-12-22')").run();
    expect(db.prepare('SELECT seen FROM badges').get()).toEqual({ seen: 0 });
    expect(() => db.prepare("INSERT INTO badges (user_id, code, earned_on) VALUES (1, 'streak-7', '2026-12-23')").run()).toThrow(/UNIQUE|PRIMARY/);
    expect(() => db.prepare("INSERT INTO badges (user_id, code, earned_on) VALUES (1, '', '2026-12-23')").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO badges (user_id, code, earned_on, seen) VALUES (1, 'x', '2026-12-23', 5)").run()).toThrow(/CHECK/);
  });

  it('household goals: unique name (any case), target range, members cascade', () => {
    const db = setup();
    db.prepare("INSERT INTO household_goals (name, target_cents, by_month, created_by) VALUES ('Vacation', 500000, '2027-06', 1)").run();
    expect(() => db.prepare("INSERT INTO household_goals (name, target_cents) VALUES ('VACATION', 1)").run()).toThrow(/UNIQUE/);
    // unique among open goals only: an archived name can be used again
    db.prepare("UPDATE household_goals SET archived = 1 WHERE name = 'Vacation'").run();
    db.prepare("INSERT INTO household_goals (name, target_cents) VALUES ('vacation', 1)").run();
    expect(() => db.prepare("INSERT INTO household_goals (name, target_cents) VALUES ('VACATION', 1)").run()).toThrow(/UNIQUE/);
    expect(() => db.prepare("INSERT INTO household_goals (name, target_cents) VALUES ('', 1)").run()).toThrow(/CHECK/);
    expect(() => db.prepare('INSERT INTO household_goals (name, target_cents) VALUES (?, 1)').run('x'.repeat(61))).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO household_goals (name, target_cents) VALUES ('A', 0)").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO household_goals (name, target_cents) VALUES ('A', 100000000001)").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO household_goals (name, target_cents, by_month) VALUES ('A', 1, '2027')").run()).toThrow(/CHECK/);
    db.prepare('INSERT INTO household_members (goal_id, user_id, account_id) VALUES (1, 1, 2), (1, 2, 3)').run();
    expect(() => db.prepare('INSERT INTO household_members (goal_id, user_id, account_id) VALUES (1, 1, 1)').run()).toThrow(/UNIQUE|PRIMARY/);
    // an account going away takes its membership with it
    db.prepare('DELETE FROM entries WHERE account_id = 3').run();
    db.prepare('DELETE FROM accounts WHERE id = 3').run();
    expect(db.prepare('SELECT user_id FROM household_members').all()).toEqual([{ user_id: 1 }]);
    db.prepare('DELETE FROM household_goals WHERE id = 1').run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM household_members').get()).toEqual({ n: 0 });
  });

  it('push, notify settings/log and server keys', () => {
    const db = setup();
    db.prepare("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (1, 'https://fcm.googleapis.com/fcm/send/a', 'p', 'a')").run();
    expect(() => db.prepare("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (2, 'https://fcm.googleapis.com/fcm/send/a', 'p', 'a')").run()).toThrow(/UNIQUE/);
    expect(db.prepare('SELECT fails, last_ok_at FROM push_subscriptions').get()).toEqual({ fails: 0, last_ok_at: null });
    db.prepare('INSERT INTO notify_settings (user_id) VALUES (1)').run();
    expect(db.prepare('SELECT remind_hour, budget, goals, recap, recurring FROM notify_settings').get())
      .toEqual({ remind_hour: 20, budget: 1, goals: 1, recap: 1, recurring: 0 });
    db.prepare('UPDATE notify_settings SET remind_hour = NULL WHERE user_id = 1').run();
    expect(() => db.prepare('UPDATE notify_settings SET remind_hour = 24 WHERE user_id = 1').run()).toThrow(/CHECK/);
    expect(() => db.prepare('UPDATE notify_settings SET budget = 2 WHERE user_id = 1').run()).toThrow(/CHECK/);
    db.prepare("INSERT INTO notify_log (user_id, key) VALUES (1, 'recap:2026-11')").run();
    expect(db.prepare("INSERT OR IGNORE INTO notify_log (user_id, key) VALUES (1, 'recap:2026-11')").run().changes).toBe(0);
    db.prepare("INSERT INTO server_keys (name, value) VALUES ('vapid', '{}')").run();
    expect(() => db.prepare("INSERT INTO server_keys (name, value) VALUES ('vapid', 'x')").run()).toThrow(/UNIQUE|PRIMARY/);
  });

  it('deleting a person removes all of their new rows and keeps shared goals they made', () => {
    const db = openDb(':memory:');
    const auth = createAuthRepo(db);
    const mk = (u: string): number => {
      const r = auth.createUser({ username: u, displayName: u, passwordHash: 'h' });
      if (!r.ok) throw new Error('dup');
      return r.id;
    };
    const me = mk('me');
    const sam = mk('sam');
    const cat = (db.prepare("SELECT id FROM categories WHERE user_id = ? AND kind = 'expense' LIMIT 1").get(me) as { id: number }).id;
    const acc = Number(db.prepare("INSERT INTO accounts (user_id, name, kind, interest_through) VALUES (?, 'S', 'savings', '2026-12')").run(me).lastInsertRowid);
    const rid = Number(db.prepare("INSERT INTO recurring (user_id, kind, amount_cents, category_id, cadence, day, next_date) VALUES (?, 'expense', 100, ?, 'monthly', 1, '2027-01-01')").run(me, cat).lastInsertRowid);
    db.prepare("INSERT INTO entries (user_id, kind, date, amount_cents, category_id, recurring_id) VALUES (?, 'expense', '2026-12-01', 100, ?, ?)").run(me, cat, rid);
    db.prepare("INSERT INTO checkins (user_id, date) VALUES (?, '2026-12-22')").run(me);
    db.prepare("INSERT INTO badges (user_id, code, earned_on) VALUES (?, 'first-entry', '2026-12-22')").run(me);
    db.prepare("INSERT INTO household_goals (name, target_cents, created_by) VALUES ('House', 1000, ?)").run(me);
    db.prepare('INSERT INTO household_members (goal_id, user_id, account_id) VALUES (1, ?, ?)').run(me, acc);
    db.prepare("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, 'https://fcm.googleapis.com/x', 'p', 'a')").run(me);
    db.prepare('INSERT INTO notify_settings (user_id) VALUES (?)').run(me);
    db.prepare("INSERT INTO notify_log (user_id, key) VALUES (?, 'k')").run(me);
    db.prepare("INSERT INTO checkins (user_id, date) VALUES (?, '2026-12-22')").run(sam);

    expect(auth.deleteUser(me)).toBe(true);
    for (const t of ['recurring', 'checkins', 'badges', 'household_members', 'push_subscriptions', 'notify_settings', 'notify_log']) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = ?`).get(me), t).toEqual({ n: 0 });
    }
    expect(db.prepare('SELECT name, created_by FROM household_goals').all()).toEqual([{ name: 'House', created_by: null }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM checkins WHERE user_id = ?').get(sam)).toEqual({ n: 1 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
});
