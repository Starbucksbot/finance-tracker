import Database from 'better-sqlite3';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type Db = Database.Database;

/** Ordered migrations. Index + 1 == PRAGMA user_version after it ran. Append only. */
function loadMigrations(): string[] {
  return [
    // 1: categories, entries, budgets
    readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'),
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

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  // The user tool can run while the app is up (docker compose exec); wait instead of failing.
  db.pragma('busy_timeout = 5000');
  migrate(db);
  db.pragma('foreign_keys = ON');
  return db;
}
