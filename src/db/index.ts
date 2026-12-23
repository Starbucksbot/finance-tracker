import Database from 'better-sqlite3';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type Db = Database.Database;

/** Ordered migrations. Index + 1 == PRAGMA user_version after it ran. Append only. */
export function loadMigrations(): string[] {
  return [
    // 1: categories, entries, budgets (the first release; later migrations rebuild these)
    `CREATE TABLE categories (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind        TEXT NOT NULL CHECK (kind IN ('expense','income')),
  color       TEXT NOT NULL DEFAULT '#7F77DD',
  archived    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE entries (
  id           INTEGER PRIMARY KEY,
  date         TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  category_id  INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
  note         TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX entries_date ON entries(date);
CREATE INDEX entries_cat_date ON entries(category_id, date);

CREATE TABLE budgets (
  category_id  INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  month        TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  limit_cents  INTEGER NOT NULL CHECK (limit_cents > 0),
  PRIMARY KEY (category_id, month)
);`,
    // 2: sessions for express-session
    `CREATE TABLE sessions (
       sid     TEXT PRIMARY KEY,
       data    TEXT NOT NULL,
       expires INTEGER NOT NULL
     );
     CREATE INDEX sessions_expires ON sessions(expires);`,
    // 3: accounts. Each category belongs to one account; entries and budgets belong to an
    // account through their category. Rows from before accounts get user_id NULL and are
    // adopted by the first account created. (Table rebuild: SQLite can't change a UNIQUE.)
    `CREATE TABLE users (
       id            INTEGER PRIMARY KEY,
       username      TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(username) BETWEEN 2 AND 32),
       display_name  TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 40),
       password_hash TEXT NOT NULL,
       created_at    TEXT NOT NULL DEFAULT (datetime('now'))
     );
     CREATE TABLE categories_new (
       id          INTEGER PRIMARY KEY,
       user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,
       name        TEXT NOT NULL COLLATE NOCASE,
       kind        TEXT NOT NULL CHECK (kind IN ('expense','income')),
       color       TEXT NOT NULL DEFAULT '#7F77DD',
       archived    INTEGER NOT NULL DEFAULT 0,
       created_at  TEXT NOT NULL DEFAULT (datetime('now')),
       UNIQUE (user_id, name)
     );
     INSERT INTO categories_new (id, user_id, name, kind, color, archived, created_at)
       SELECT id, NULL, name, kind, color, archived, created_at FROM categories;
     DROP TABLE categories;
     ALTER TABLE categories_new RENAME TO categories;
     CREATE INDEX categories_user ON categories(user_id, kind);
     DELETE FROM sessions;`,
    // 4: a temporary password set on the server must be replaced by its owner at first sign-in.
    `ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0
       CHECK (must_change_password IN (0, 1));`,
    // 5: money accounts (checking, savings, cards, loans), goals, and entries that know their
    // owner, what kind of move they are, and which account(s) they touch. Balances are never
    // stored: each one is its opening balance plus the entries on it.
    // Entries from before this keep account_id NULL: they stay as history and move no balance.
    `CREATE TABLE accounts (
       id               INTEGER PRIMARY KEY,
       user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       name             TEXT NOT NULL COLLATE NOCASE CHECK (length(name) BETWEEN 1 AND 40),
       kind             TEXT NOT NULL CHECK (kind IN ('checking','savings','card','loan')),
       -- cash: what's in it (may be below zero); card/loan: what's owed (never below zero)
       opening_cents    INTEGER NOT NULL DEFAULT 0
                        CHECK (abs(opening_cents) <= 100000000000
                               AND (kind IN ('checking','savings') OR opening_cents >= 0)),
       apr_bp           INTEGER NOT NULL DEFAULT 0 CHECK (apr_bp BETWEEN 0 AND 10000), -- 24.99 % = 2499
       plan_cents       INTEGER CHECK (plan_cents BETWEEN 1 AND 10000000),   -- planned monthly payment
       min_cents        INTEGER CHECK (min_cents BETWEEN 1 AND 10000000),    -- minimum payment
       due_day          INTEGER CHECK (due_day BETWEEN 1 AND 31),
       color            TEXT NOT NULL DEFAULT '#7F77DD'
                        CHECK (color GLOB '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]'),
       -- loans: last month whose interest was added (on its 1st); never earlier than the month it
       -- was made. Cards get interest from the statement instead (paid in full = none charged).
       interest_through TEXT NOT NULL CHECK (interest_through GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
       archived         INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
       created_at       TEXT NOT NULL DEFAULT (datetime('now')),
       UNIQUE (user_id, name),
       CHECK (kind IN ('card','loan')
              OR (apr_bp = 0 AND plan_cents IS NULL AND min_cents IS NULL AND due_day IS NULL))
     );
     CREATE INDEX accounts_user ON accounts(user_id, kind);

     CREATE TABLE entries_new (
       id            INTEGER PRIMARY KEY,
       user_id       INTEGER REFERENCES users(id) ON DELETE CASCADE, -- NULL only for data from before accounts
       kind          TEXT NOT NULL CHECK (kind IN ('expense','income','payment','transfer','adjust','interest')),
       date          TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
       -- always above zero, except a balance fix, which is the signed difference
       amount_cents  INTEGER NOT NULL CHECK (CASE WHEN kind = 'adjust' THEN amount_cents <> 0 ELSE amount_cents > 0 END
                                             AND abs(amount_cents) <= 100000000000),
       category_id   INTEGER REFERENCES categories(id) ON DELETE RESTRICT,
       account_id    INTEGER REFERENCES accounts(id) ON DELETE RESTRICT, -- paid from / paid into / fixed
       to_account_id INTEGER REFERENCES accounts(id) ON DELETE RESTRICT, -- debt paid / money moved to
       note          TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
       created_at    TEXT NOT NULL DEFAULT (datetime('now')),
       updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
       CHECK ((kind IN ('expense','income')) = (category_id IS NOT NULL)),
       CHECK (kind IN ('expense','income') OR account_id IS NOT NULL),
       CHECK ((kind IN ('payment','transfer')) = (to_account_id IS NOT NULL)),
       CHECK (to_account_id IS NULL OR to_account_id <> account_id)
     );
     INSERT INTO entries_new (id, user_id, kind, date, amount_cents, category_id, note, created_at, updated_at)
       SELECT e.id, c.user_id, c.kind, e.date, e.amount_cents, e.category_id, e.note, e.created_at, e.updated_at
       FROM entries e JOIN categories c ON c.id = e.category_id;
     DROP TABLE entries;
     ALTER TABLE entries_new RENAME TO entries;
     CREATE INDEX entries_date ON entries(date);
     CREATE INDEX entries_cat_date ON entries(category_id, date);
     CREATE INDEX entries_user_date ON entries(user_id, date);
     CREATE INDEX entries_account ON entries(account_id, date);
     CREATE INDEX entries_to_account ON entries(to_account_id, date);
     -- interest at most once per debt per month (automatic for loans, from the statement for cards)
     CREATE UNIQUE INDEX entries_interest_once ON entries(account_id, substr(date, 1, 7)) WHERE kind = 'interest';

     CREATE TABLE goals (
       id           INTEGER PRIMARY KEY,
       user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       kind         TEXT NOT NULL CHECK (kind IN ('payoff','save')),
       account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
       name         TEXT NOT NULL DEFAULT '' CHECK (length(name) <= 40),
       target_cents INTEGER CHECK (target_cents BETWEEN 1 AND 100000000000), -- save goals only
       by_month     TEXT CHECK (by_month IS NULL OR by_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
       start_cents  INTEGER NOT NULL, -- owed (payoff) or saved (save) when the goal was set
       created_at   TEXT NOT NULL DEFAULT (datetime('now')),
       CHECK ((kind = 'save') = (target_cents IS NOT NULL))
     );
     CREATE INDEX goals_user ON goals(user_id);`,

    // 6: each person's own currency and time zone (NULL = the server's CURRENCY / TZ).
    `ALTER TABLE users ADD COLUMN currency TEXT CHECK (currency IS NULL OR currency GLOB '[A-Z][A-Z][A-Z]');
     ALTER TABLE users ADD COLUMN time_zone TEXT CHECK (time_zone IS NULL OR length(time_zone) BETWEEN 1 AND 64);`,

    // 7: savings earn interest (apr_bp holds the APY for them), investment accounts, and money
    // added to or taken out of a savings/investment account from outside the app's accounts.
    `CREATE TABLE accounts_new (
       id               INTEGER PRIMARY KEY,
       user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       name             TEXT NOT NULL COLLATE NOCASE CHECK (length(name) BETWEEN 1 AND 40),
       kind             TEXT NOT NULL CHECK (kind IN ('checking','savings','investment','card','loan')),
       -- checking/savings: what's in it (may be below zero); investment: what it's worth;
       -- card/loan: what's owed (never below zero)
       opening_cents    INTEGER NOT NULL DEFAULT 0
                        CHECK (abs(opening_cents) <= 100000000000
                               AND (kind IN ('checking','savings') OR opening_cents >= 0)),
       -- card/loan: APR; savings: APY. 24.99 % = 2499
       apr_bp           INTEGER NOT NULL DEFAULT 0 CHECK (apr_bp BETWEEN 0 AND 10000),
       plan_cents       INTEGER CHECK (plan_cents BETWEEN 1 AND 10000000),   -- planned monthly payment
       min_cents        INTEGER CHECK (min_cents BETWEEN 1 AND 10000000),    -- minimum payment
       due_day          INTEGER CHECK (due_day BETWEEN 1 AND 31),
       color            TEXT NOT NULL DEFAULT '#7F77DD'
                        CHECK (color GLOB '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]'),
       -- loans and savings: last month whose interest was added (on its 1st); never earlier than
       -- the month it was made. Cards get interest from the statement instead.
       interest_through TEXT NOT NULL CHECK (interest_through GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
       archived         INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
       created_at       TEXT NOT NULL DEFAULT (datetime('now')),
       UNIQUE (user_id, name),
       CHECK (kind IN ('card','loan') OR (plan_cents IS NULL AND min_cents IS NULL AND due_day IS NULL)),
       CHECK (kind IN ('card','loan','savings') OR apr_bp = 0)
     );
     INSERT INTO accounts_new (id, user_id, name, kind, opening_cents, apr_bp, plan_cents, min_cents, due_day,
                               color, interest_through, archived, created_at)
       SELECT id, user_id, name, kind, opening_cents, apr_bp, plan_cents, min_cents, due_day,
              color, interest_through, archived, created_at FROM accounts;
     DROP TABLE accounts;
     ALTER TABLE accounts_new RENAME TO accounts;
     CREATE INDEX accounts_user ON accounts(user_id, kind);

     CREATE TABLE entries_new (
       id            INTEGER PRIMARY KEY,
       user_id       INTEGER REFERENCES users(id) ON DELETE CASCADE, -- NULL only for data from before accounts
       kind          TEXT NOT NULL CHECK (kind IN ('expense','income','payment','transfer','adjust','interest',
                                                   'deposit','withdrawal')),
       date          TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
       -- always above zero, except a balance fix, which is the signed difference
       amount_cents  INTEGER NOT NULL CHECK (CASE WHEN kind = 'adjust' THEN amount_cents <> 0 ELSE amount_cents > 0 END
                                             AND abs(amount_cents) <= 100000000000),
       category_id   INTEGER REFERENCES categories(id) ON DELETE RESTRICT,
       account_id    INTEGER REFERENCES accounts(id) ON DELETE RESTRICT, -- paid from / paid into / fixed
       to_account_id INTEGER REFERENCES accounts(id) ON DELETE RESTRICT, -- debt paid / money moved to
       note          TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
       created_at    TEXT NOT NULL DEFAULT (datetime('now')),
       updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
       CHECK ((kind IN ('expense','income')) = (category_id IS NOT NULL)),
       CHECK (kind IN ('expense','income') OR account_id IS NOT NULL),
       CHECK ((kind IN ('payment','transfer')) = (to_account_id IS NOT NULL)),
       CHECK (to_account_id IS NULL OR to_account_id <> account_id)
     );
     INSERT INTO entries_new (id, user_id, kind, date, amount_cents, category_id, account_id, to_account_id,
                              note, created_at, updated_at)
       SELECT id, user_id, kind, date, amount_cents, category_id, account_id, to_account_id,
              note, created_at, updated_at FROM entries;
     DROP TABLE entries;
     ALTER TABLE entries_new RENAME TO entries;
     CREATE INDEX entries_date ON entries(date);
     CREATE INDEX entries_cat_date ON entries(category_id, date);
     CREATE INDEX entries_user_date ON entries(user_id, date);
     CREATE INDEX entries_account ON entries(account_id, date);
     CREATE INDEX entries_to_account ON entries(to_account_id, date);
     -- interest at most once per account per month
     CREATE UNIQUE INDEX entries_interest_once ON entries(account_id, substr(date, 1, 7)) WHERE kind = 'interest';`,

    // 8: repeating entries, habits (check-ins, badges), shared household goals and Android push.
    // Not deployed yet: later build steps may amend this migration instead of adding a 9th.
    `CREATE TABLE recurring (
       id           INTEGER PRIMARY KEY,
       user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       kind         TEXT NOT NULL CHECK (kind IN ('expense','income','deposit')),
       amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 1 AND 10000000),
       category_id  INTEGER REFERENCES categories(id) ON DELETE RESTRICT, -- expense/income only
       account_id   INTEGER REFERENCES accounts(id) ON DELETE CASCADE,    -- deposit only (savings/investment)
       note         TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
       cadence      TEXT NOT NULL CHECK (cadence IN ('monthly','weekly','biweekly')),
       -- monthly: day of the month 1–31 (clamped to the month's last day); weekly/biweekly: 0–6 = Sun–Sat
       day          INTEGER NOT NULL CHECK (CASE WHEN cadence = 'monthly' THEN day BETWEEN 1 AND 31
                                                 ELSE day BETWEEN 0 AND 6 END),
       next_date    TEXT NOT NULL CHECK (next_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
       paused       INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
       created_at   TEXT NOT NULL DEFAULT (datetime('now')),
       CHECK ((kind IN ('expense','income')) = (category_id IS NOT NULL)),
       CHECK ((kind = 'deposit') = (account_id IS NOT NULL))
     );
     CREATE INDEX recurring_user ON recurring(user_id);
     CREATE INDEX recurring_due ON recurring(user_id, paused, next_date);
     CREATE INDEX recurring_category ON recurring(category_id);
     CREATE INDEX recurring_account ON recurring(account_id);

     ALTER TABLE entries ADD COLUMN recurring_id INTEGER REFERENCES recurring(id) ON DELETE SET NULL;
     CREATE INDEX entries_recurring ON entries(recurring_id);

     -- "Nothing spent today"
     CREATE TABLE checkins (
       user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       date    TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
       PRIMARY KEY (user_id, date)
     );

     -- earned once, never revoked; the code embeds the period/target (streak-30, under-budget-2026-11, goal-12-50)
     CREATE TABLE badges (
       user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       code      TEXT NOT NULL CHECK (length(code) BETWEEN 1 AND 80),
       earned_on TEXT NOT NULL CHECK (earned_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
       seen      INTEGER NOT NULL DEFAULT 0 CHECK (seen IN (0, 1)),
       PRIMARY KEY (user_id, code)
     );

     -- shared goals: everyone sees the list and the total, never another member's account or entries
     CREATE TABLE household_goals (
       id           INTEGER PRIMARY KEY,
       name         TEXT NOT NULL COLLATE NOCASE CHECK (length(name) BETWEEN 1 AND 60), -- unique among open goals (below)
       target_cents INTEGER NOT NULL CHECK (target_cents BETWEEN 1 AND 100000000000),
       by_month     TEXT CHECK (by_month IS NULL OR by_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
       created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
       created_at   TEXT NOT NULL DEFAULT (datetime('now')),
       archived     INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
     );
     -- a removed (archived) goal's name can be used again
     CREATE UNIQUE INDEX household_goals_open_name ON household_goals(name COLLATE NOCASE) WHERE archived = 0;
     CREATE TABLE household_members (
       goal_id    INTEGER NOT NULL REFERENCES household_goals(id) ON DELETE CASCADE,
       user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, -- the member's own savings/investment
       joined_at  TEXT NOT NULL DEFAULT (datetime('now')),
       PRIMARY KEY (goal_id, user_id)
     );
     CREATE INDEX household_members_user ON household_members(user_id);
     CREATE INDEX household_members_account ON household_members(account_id);

     CREATE TABLE push_subscriptions (
       id         INTEGER PRIMARY KEY,
       user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       endpoint   TEXT NOT NULL UNIQUE CHECK (length(endpoint) BETWEEN 1 AND 1000),
       p256dh     TEXT NOT NULL CHECK (length(p256dh) BETWEEN 1 AND 200),
       auth       TEXT NOT NULL CHECK (length(auth) BETWEEN 1 AND 100),
       created_at TEXT NOT NULL DEFAULT (datetime('now')),
       last_ok_at TEXT,
       fails      INTEGER NOT NULL DEFAULT 0 CHECK (fails >= 0)
     );
     CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);

     -- a missing row means the defaults below
     CREATE TABLE notify_settings (
       user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
       remind_hour INTEGER DEFAULT 20 CHECK (remind_hour IS NULL OR remind_hour BETWEEN 0 AND 23), -- local; NULL = off
       budget      INTEGER NOT NULL DEFAULT 1 CHECK (budget IN (0, 1)),
       goals       INTEGER NOT NULL DEFAULT 1 CHECK (goals IN (0, 1)),
       recap       INTEGER NOT NULL DEFAULT 1 CHECK (recap IN (0, 1)),
       recurring   INTEGER NOT NULL DEFAULT 0 CHECK (recurring IN (0, 1))
     );

     -- every push is deduped through here; rows older than 120 days are pruned
     CREATE TABLE notify_log (
       user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       key     TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 120),
       sent_at TEXT NOT NULL DEFAULT (datetime('now')),
       PRIMARY KEY (user_id, key)
     );
     CREATE INDEX notify_log_sent ON notify_log(sent_at);

     -- server-wide values generated on first use (the VAPID key pair, the app's https origin)
     CREATE TABLE server_keys (
       name  TEXT PRIMARY KEY,
       value TEXT NOT NULL
     );`,
  ];
}

export function migrate(db: Db, migrations: string[] = loadMigrations()): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current >= migrations.length) return;
  // Table rebuilds need foreign keys off (it can't change inside a transaction).
  const fkWasOn = db.pragma('foreign_keys', { simple: true }) === 1;
  db.pragma('foreign_keys = OFF');
  try {
    for (let v = current; v < migrations.length; v++) {
      const sql = migrations[v] as string;
      db.transaction(() => {
        db.exec(sql);
        const broken = db.pragma('foreign_key_check') as unknown[];
        if (broken.length > 0) throw new Error(`migration ${v + 1} broke ${broken.length} foreign key(s)`);
        db.pragma(`user_version = ${v + 1}`);
      })();
    }
  } finally {
    if (fkWasOn) db.pragma('foreign_keys = ON');
  }
}

export interface OpenOptions {
  /**
   * Before upgrading an existing database, save a copy of it here as
   * finance-pre-v<N>-<YYYY-MM-DD>.db (N = the version it's upgraded to), so any upgrade can be
   * undone. The nightly backups never prune these.
   */
  snapshotDir?: string;
  /** Date for the snapshot's name. Default: today (UTC). */
  today?: string;
}

/**
 * Copy the database before pending migrations run. Skipped for a brand-new database (nothing
 * to lose) or when today's copy for this version already exists (an earlier start got that far).
 * If the copy fails, nothing is migrated: the error stops the app instead.
 */
function snapshotBeforeMigrating(db: Db, migrations: string[], opts: OpenOptions): string | undefined {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (!opts.snapshotDir || current === 0 || current >= migrations.length) return undefined;
  const day = opts.today ?? new Date().toISOString().slice(0, 10);
  const file = join(opts.snapshotDir, `finance-pre-v${migrations.length}-${day}.db`);
  // Only a finished copy ever has the final name: it's written as .partial, then renamed.
  if (existsSync(file)) return file;
  const partial = `${file}.partial`;
  const clearPartial = (): void => {
    for (const f of [partial, `${partial}-journal`]) rmSync(f, { force: true });
  };
  try {
    mkdirSync(opts.snapshotDir, { recursive: true });
    clearPartial(); // left by a copy that was cut short
    db.prepare('VACUUM INTO ?').run(partial); // a consistent, compact copy
    renameSync(partial, file);
  } catch (err) {
    try { clearPartial(); } catch { /* the original error matters more */ }
    const e = err as NodeJS.ErrnoException;
    throw Object.assign(
      new Error(
        `Couldn't save a copy of the database to ${file} before upgrading it, so nothing was changed: ${e.message}`,
        { cause: err },
      ),
      { code: e.code },
    );
  }
  return file;
}

export function openDb(path: string, opts: OpenOptions = {}): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  // The user tool can run while the app is up (docker compose exec); wait instead of failing.
  db.pragma('busy_timeout = 5000');
  const migrations = loadMigrations();
  if (path !== ':memory:') snapshotBeforeMigrating(db, migrations, opts);
  migrate(db, migrations);
  db.pragma('foreign_keys = ON');
  return db;
}
