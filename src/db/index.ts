import Database from 'better-sqlite3';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { seedCategoriesIfEmpty } from './repo.js';

export type Db = Database.Database;

/** Ordered migrations. Index + 1 == PRAGMA user_version after it ran. Append only. */
function loadMigrations(): string[] {
  return [
    readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'),
    `CREATE TABLE sessions (
       sid     TEXT PRIMARY KEY,
       data    TEXT NOT NULL,
       expires INTEGER NOT NULL
     );
     CREATE INDEX sessions_expires ON sessions(expires);`,
  ];
}

export function migrate(db: Db, migrations: string[] = loadMigrations()): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < migrations.length; v++) {
    const sql = migrations[v] as string;
    db.transaction(() => {
      db.exec(sql);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  seedCategoriesIfEmpty(db);
  return db;
}
