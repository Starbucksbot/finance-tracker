import Database from 'better-sqlite3';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type Db = Database.Database;

/**
 * Ordered migrations. Index + 1 == PRAGMA user_version after it ran. Append only, and every
 * migration here is frozen: a database that already ran one never runs it again, so an edit
 * would silently never reach it. Any later change is a new migration at the end.
 */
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
    // Frozen: never edit; a change is a new migration at the end.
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

    // 9: standing budgets (a limit holds from its month on; a NULL limit ends it), rollover,
    // split entries, CSV import (rules, saved column mappings, preview batches), weekly
    // challenges and the opt-in streak board.
    // Frozen: never edit; a change is a new migration at the end.
    `CREATE TABLE budgets_new (
       category_id  INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
       month        TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
       -- applies from this month until the category's next row; NULL = no limit from this month on
       limit_cents  INTEGER CHECK (limit_cents IS NULL OR limit_cents > 0),
       PRIMARY KEY (category_id, month)
     );
     INSERT INTO budgets_new (category_id, month, limit_cents) SELECT category_id, month, limit_cents FROM budgets;
     DROP TABLE budgets;
     ALTER TABLE budgets_new RENAME TO budgets;
     -- a category archived before this stays without a limit after the last month it had one
     -- (archiving now ends its limit the same way)
     INSERT INTO budgets (category_id, month, limit_cents)
       SELECT b.category_id, strftime('%Y-%m', max(b.month) || '-01', '+1 month'), NULL
       FROM budgets b JOIN categories c ON c.id = b.category_id
       WHERE c.archived = 1
       GROUP BY b.category_id;
     -- version 8 had a limit only in months with their own row: past months without one (gaps and
     -- the months after a category's last row) stay without a limit. From this month on, the last
     -- limit carries forward.
     INSERT INTO budgets (category_id, month, limit_cents)
       SELECT b.category_id, strftime('%Y-%m', b.month || '-01', '+1 month'), NULL
       FROM budgets b
       WHERE b.limit_cents IS NOT NULL
         AND strftime('%Y-%m', b.month || '-01', '+1 month') < strftime('%Y-%m', 'now')
         AND NOT EXISTS (SELECT 1 FROM budgets n
                         WHERE n.category_id = b.category_id
                           AND n.month = strftime('%Y-%m', b.month || '-01', '+1 month'));

     -- what's left of an expense category's budget carries into the next month from this month on; NULL = off
     ALTER TABLE categories ADD COLUMN rollover_from TEXT
       CHECK (rollover_from IS NULL OR rollover_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]');

     -- the parts of one split entry share an id
     ALTER TABLE entries ADD COLUMN split_id TEXT CHECK (split_id IS NULL OR length(split_id) BETWEEN 1 AND 64);
     -- set on entries made by a CSV import: the same bank line is never imported twice
     ALTER TABLE entries ADD COLUMN import_hash TEXT CHECK (import_hash IS NULL OR length(import_hash) BETWEEN 1 AND 128);
     CREATE INDEX entries_split ON entries(split_id) WHERE split_id IS NOT NULL;
     CREATE UNIQUE INDEX entries_import_hash ON entries(user_id, import_hash) WHERE import_hash IS NOT NULL;

     -- learned on import: a merchant key (lowercase) → category
     CREATE TABLE category_rules (
       id          INTEGER PRIMARY KEY,
       user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       pattern     TEXT NOT NULL CHECK (length(pattern) BETWEEN 1 AND 60 AND pattern = lower(pattern)),
       category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
       created_at  TEXT NOT NULL DEFAULT (datetime('now')),
       UNIQUE (user_id, pattern)
     );
     CREATE INDEX category_rules_category ON category_rules(category_id);

     -- a bank's column mapping, keyed by its normalised header row (JSON, validated on read)
     CREATE TABLE import_profiles (
       user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       signature  TEXT NOT NULL CHECK (length(signature) BETWEEN 1 AND 2000),
       mapping    TEXT NOT NULL CHECK (length(mapping) BETWEEN 2 AND 4000),
       updated_at TEXT NOT NULL DEFAULT (datetime('now')),
       PRIMARY KEY (user_id, signature)
     );

     -- an import waiting for review (preview), imported (done) or dropped (cancelled)
     CREATE TABLE import_batches (
       id         INTEGER PRIMARY KEY,
       user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       created_at TEXT NOT NULL DEFAULT (datetime('now')),
       file_name  TEXT NOT NULL DEFAULT '' CHECK (length(file_name) <= 120),
       status     TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','done','cancelled')),
       -- the file's text while the preview is open (re-read when the person flips the date order,
       -- the sign or picks columns); cleared once imported
       source     TEXT CHECK (source IS NULL OR length(source) <= 3000000),
       -- how the file was read: columns, date order, sign, header signature (JSON, validated on read)
       options    TEXT NOT NULL DEFAULT '{}' CHECK (length(options) <= 8000)
     );
     CREATE INDEX import_batches_user ON import_batches(user_id, status, created_at);
     -- one line of the file; a row that couldn't be read (flag 'error') may lack date/amount/kind and is never included
     CREATE TABLE import_rows (
       batch_id     INTEGER NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
       row_no       INTEGER NOT NULL CHECK (row_no >= 1),
       date         TEXT CHECK (date IS NULL OR date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
       amount_cents INTEGER CHECK (amount_cents IS NULL OR amount_cents BETWEEN 1 AND 100000000000),
       kind         TEXT CHECK (kind IS NULL OR kind IN ('expense','income')),
       description  TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 200),
       category_id  INTEGER REFERENCES categories(id) ON DELETE SET NULL,
       -- what the app picked; a different category_id on import teaches a rule
       suggested_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
       include      INTEGER NOT NULL DEFAULT 1 CHECK (include IN (0, 1)),
       flag         TEXT CHECK (flag IS NULL OR flag IN ('duplicate','already_imported','pending','transfer','error')),
       error        TEXT CHECK (error IS NULL OR length(error) <= 200),
       hash         TEXT CHECK (hash IS NULL OR length(hash) BETWEEN 1 AND 128),
       PRIMARY KEY (batch_id, row_no),
       CHECK (flag IS 'error' OR (date IS NOT NULL AND amount_cents IS NOT NULL AND kind IS NOT NULL)),
       CHECK (flag IS NOT 'error' OR include = 0)
     );
     CREATE INDEX import_rows_category ON import_rows(category_id);
     CREATE INDEX import_rows_suggested ON import_rows(suggested_id);

     -- weekly challenges (Monday–Sunday in the person's zone); at most 3 active (checked in the repo).
     -- AUTOINCREMENT: a won challenge's badge is 'challenge-<id>', so an id is never handed out twice.
     CREATE TABLE challenges (
       id          INTEGER PRIMARY KEY AUTOINCREMENT,
       user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       kind        TEXT NOT NULL CHECK (kind IN ('no_category','under_amount','no_spend_days','log_every_day')),
       category_id INTEGER REFERENCES categories(id) ON DELETE CASCADE,
       target      INTEGER, -- under_amount: cents; no_spend_days / log_every_day: days
       week_start  TEXT NOT NULL CHECK (week_start GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
                                        AND date(week_start) IS week_start -- a real date
                                        AND strftime('%w', week_start) IS '1'), -- a Monday
       -- the day it was started (mid-week starts count from here); NULL = the whole week
       start_date  TEXT CHECK (start_date IS NULL OR (date(start_date) IS start_date
                                AND start_date >= week_start AND start_date <= date(week_start, '+6 days'))),
       status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','won','lost','cancelled')),
       created_at  TEXT NOT NULL DEFAULT (datetime('now')),
       CHECK ((kind IN ('no_category','under_amount')) = (category_id IS NOT NULL)),
       CHECK (kind <> 'under_amount' OR (target IS NOT NULL AND target BETWEEN 1 AND 10000000)),
       CHECK (kind <> 'no_spend_days' OR (target IS NOT NULL AND target BETWEEN 1 AND 7)),
       CHECK (kind <> 'log_every_day' OR target IS NULL OR target BETWEEN 1 AND 7),
       CHECK (kind <> 'no_category' OR target IS NULL)
     );
     CREATE INDEX challenges_user ON challenges(user_id, status);
     CREATE INDEX challenges_category ON challenges(category_id);

     -- opt-in: show my streak on the household streak board
     ALTER TABLE users ADD COLUMN share_streak INTEGER NOT NULL DEFAULT 0 CHECK (share_streak IN (0, 1));`,

    // 10: refunds (money back on a purchase: an expense category, lowers that category's
    // spending; not income), entries marked as imported (they don't count as activity for the
    // streak), each account's rate history (interest redone after a back-dated change uses the
    // rate that applied that month), an end month for a category's rollover, and card/loan
    // payments that don't come from one of the app's accounts (account_id NULL), and the entry a
    // repeating rule was set up from.
    // Frozen: never edit; a change is a new migration at the end (11).
    `CREATE TABLE entries_new (
       id            INTEGER PRIMARY KEY,
       user_id       INTEGER REFERENCES users(id) ON DELETE CASCADE, -- NULL only for data from before accounts
       kind          TEXT NOT NULL CHECK (kind IN ('expense','income','refund','payment','transfer','adjust','interest',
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
       recurring_id  INTEGER REFERENCES recurring(id) ON DELETE SET NULL,
       split_id      TEXT CHECK (split_id IS NULL OR length(split_id) BETWEEN 1 AND 64),
       import_hash   TEXT CHECK (import_hash IS NULL OR length(import_hash) BETWEEN 1 AND 128),
       -- made by a bank CSV import (with or without a hash): not something the person logged by hand
       imported      INTEGER NOT NULL DEFAULT 0 CHECK (imported IN (0, 1)),
       CHECK ((kind IN ('expense','income','refund')) = (category_id IS NOT NULL)),
       -- a payment may come from outside the app's accounts (account_id NULL: "just paid")
       CHECK (kind IN ('expense','income','refund','payment') OR account_id IS NOT NULL),
       CHECK ((kind IN ('payment','transfer')) = (to_account_id IS NOT NULL)),
       CHECK (to_account_id IS NULL OR to_account_id <> account_id)
     );
     INSERT INTO entries_new (id, user_id, kind, date, amount_cents, category_id, account_id, to_account_id,
                              note, created_at, updated_at, recurring_id, split_id, import_hash, imported)
       SELECT id, user_id, kind, date, amount_cents, category_id, account_id, to_account_id,
              note, created_at, updated_at, recurring_id, split_id, import_hash, import_hash IS NOT NULL FROM entries;
     DROP TABLE entries;
     ALTER TABLE entries_new RENAME TO entries;
     CREATE INDEX entries_date ON entries(date);
     CREATE INDEX entries_cat_date ON entries(category_id, date);
     CREATE INDEX entries_user_date ON entries(user_id, date);
     CREATE INDEX entries_account ON entries(account_id, date);
     CREATE INDEX entries_to_account ON entries(to_account_id, date);
     CREATE UNIQUE INDEX entries_interest_once ON entries(account_id, substr(date, 1, 7)) WHERE kind = 'interest';
     CREATE INDEX entries_recurring ON entries(recurring_id);
     CREATE INDEX entries_split ON entries(split_id) WHERE split_id IS NOT NULL;
     CREATE UNIQUE INDEX entries_import_hash ON entries(user_id, import_hash) WHERE import_hash IS NOT NULL;

     -- the yearly rate (APR/APY) an account had from a month on: interest added on the 1st of a
     -- month uses the row with the greatest from_month at or before it (the earliest row before that)
     CREATE TABLE account_rates (
       account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
       from_month TEXT NOT NULL CHECK (from_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
       apr_bp     INTEGER NOT NULL CHECK (apr_bp BETWEEN 0 AND 10000),
       PRIMARY KEY (account_id, from_month)
     );
     -- what's known about the accounts already there: the rate they have now, since they were made
     INSERT INTO account_rates (account_id, from_month, apr_bp)
       SELECT id, min(interest_through, substr(created_at, 1, 7)), apr_bp FROM accounts;

     -- rollover is off again from this month on (NULL = no end)
     ALTER TABLE categories ADD COLUMN rollover_until TEXT
       CHECK (rollover_until IS NULL OR rollover_until GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]');

     -- the hand-entered entry a repeating rule was set up from (its first occurrence; the rule
     -- starts at the next one): the Home daily amount sets it aside as a bill, like the repeats
     ALTER TABLE recurring ADD COLUMN first_entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL;`,
    // 11: "Card and loan payments due" push choice (on for everyone who already has choices saved,
    // like the default for people who never chose)
    `ALTER TABLE notify_settings ADD COLUMN due INTEGER NOT NULL DEFAULT 1 CHECK (due IN (0, 1));`,
  ];
}

/**
 * The database can't be brought to this build's version. Nothing was changed: each migration
 * runs in its own transaction and a newer database is never touched.
 * `kind`: 'newer' = the database was upgraded by a newer build; 'failed' = a migration failed.
 */
export class DatabaseVersionError extends Error {
  constructor(
    readonly kind: 'newer' | 'failed',
    readonly dbVersion: number,
    readonly knownVersion: number,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'DatabaseVersionError';
  }
}

export function migrate(db: Db, migrations: string[] = loadMigrations()): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > migrations.length) {
    throw new DatabaseVersionError(
      'newer',
      current,
      migrations.length,
      `This database was upgraded by a newer version of the app (database v${current}; this version knows up to ` +
        `v${migrations.length}). Nothing was changed. Run the newer version again, or restore the copy saved ` +
        // A copy is named after the version it was upgraded TO (one update can jump several), so
        // the one this build can run is the lowest-numbered copy above what it knows.
        `before that upgrade: of the data/backups/finance-pre-v<N>-*.db files with N from v${migrations.length + 1} to ` +
        `v${current}, the one with the lowest N (README → Undo an update).`,
    );
  }
  if (current === migrations.length) return;
  // Table rebuilds need foreign keys off (it can't change inside a transaction).
  const fkWasOn = db.pragma('foreign_keys', { simple: true }) === 1;
  db.pragma('foreign_keys = OFF');
  try {
    for (let v = current; v < migrations.length; v++) {
      const sql = migrations[v] as string;
      try {
        db.transaction(() => {
          db.exec(sql);
          const broken = db.pragma('foreign_key_check') as unknown[];
          if (broken.length > 0) throw new Error(`migration ${v + 1} broke ${broken.length} foreign key(s)`);
          db.pragma(`user_version = ${v + 1}`);
        })();
      } catch (err) {
        throw new DatabaseVersionError(
          'failed',
          v,
          migrations.length,
          `Upgrading the database to v${v + 1} failed: ${err instanceof Error ? err.message : String(err)}. ` +
            `The database was left at v${v}; that step changed nothing. Go back to the previous version of the app ` +
            '(README → Undo an update).',
          { cause: err },
        );
      }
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
    mkdirSync(opts.snapshotDir, { recursive: true, mode: 0o700 });
    clearPartial(); // left by a copy that was cut short
    db.prepare('VACUUM INTO ?').run(partial); // a consistent, compact copy
    chmodSync(partial, 0o600);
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

/** Owner-only modes for the database and its WAL files (best effort: never stops the app). */
function restrictFiles(path: string): void {
  for (const f of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      if (existsSync(f)) chmodSync(f, 0o600);
    } catch {
      /* not our file (e.g. a read-only mount): the umask in main.ts still covers new files */
    }
  }
}

export function openDb(path: string, opts: OpenOptions = {}): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  if (path !== ':memory:') restrictFiles(path);
  // The user tool can run while the app is up (docker compose exec); wait instead of failing.
  db.pragma('busy_timeout = 5000');
  // Deleted rows (a bank file's text once it's imported or dropped) are overwritten, not left in
  // free pages that the nightly backups would copy.
  db.pragma('secure_delete = ON');
  const migrations = loadMigrations();
  if (path !== ':memory:') snapshotBeforeMigrating(db, migrations, opts);
  migrate(db, migrations);
  db.pragma('foreign_keys = ON');
  return db;
}
