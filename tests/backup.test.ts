import Database from 'better-sqlite3';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupFileName, msUntilNext, pruneBackups, runBackup, startBackups } from '../src/backup.js';
import { loadMigrations, openDb } from '../src/db/index.js';
import { createRepo } from '../src/db/repo.js';
import { addUser } from './helpers.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'finance-backup-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const at = (iso: string) => () => new Date(iso);
const listing = async () => (await readdir(dir)).sort();

function dbWithEntry() {
  const db = openDb(':memory:');
  addUser(db, 'me');
  createRepo(db, 1).createEntry({ date: '2026-03-02', amountCents: 1234, categoryId: 1, note: 'kept' });
  return db;
}

describe('file naming and timing', () => {
  it('names by UTC date', () => {
    expect(backupFileName(new Date('2026-03-05T23:59:00Z'))).toBe('finance-2026-03-05.db');
    expect(backupFileName(new Date('2026-12-31T00:00:00Z'))).toBe('finance-2026-12-31.db');
  });

  it('msUntilNext is always in the future', () => {
    const H = 3_600_000;
    expect(msUntilNext(new Date('2026-03-05T01:00:00Z'), 3)).toBe(2 * H);
    expect(msUntilNext(new Date('2026-03-05T03:00:00Z'), 3)).toBe(24 * H); // exactly at the hour → tomorrow
    expect(msUntilNext(new Date('2026-03-05T04:30:00Z'), 3)).toBe(22.5 * H);
    expect(msUntilNext(new Date('2026-12-31T23:00:00Z'), 3)).toBe(4 * H); // across the year end
  });
});

describe('runBackup', () => {
  it('writes a consistent, openable copy named for today', async () => {
    const db = dbWithEntry();
    const path = await runBackup({ db, dir, keep: 30, hourUtc: 3, now: at('2026-03-05T03:00:00Z') });
    expect(path).toBe(join(dir, 'finance-2026-03-05.db'));
    expect(await listing()).toEqual(['finance-2026-03-05.db']); // no .partial left behind

    const copy = new Database(path!, { readonly: true });
    expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(copy.prepare('SELECT note FROM entries').all()).toEqual([{ note: 'kept' }]);
    expect(copy.pragma('user_version', { simple: true })).toBe(loadMigrations().length);
    copy.close();
  });

  it('creates the folder if needed and overwrites the same day', async () => {
    const db = dbWithEntry();
    const nested = join(dir, 'a', 'b');
    await runBackup({ db, dir: nested, keep: 30, hourUtc: 3, now: at('2026-03-05T03:00:00Z') });
    createRepo(db, 1).createEntry({ date: '2026-03-03', amountCents: 1, categoryId: 1, note: 'later' });
    await runBackup({ db, dir: nested, keep: 30, hourUtc: 3, now: at('2026-03-05T22:00:00Z') });
    expect(await readdir(nested)).toEqual(['finance-2026-03-05.db']);
    const copy = new Database(join(nested, 'finance-2026-03-05.db'), { readonly: true });
    expect(copy.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 2 });
    copy.close();
  });

  it('prunes to BACKUP_KEEP, newest survive', async () => {
    const db = dbWithEntry();
    for (let d = 1; d <= 5; d++) {
      await runBackup({ db, dir, keep: 3, hourUtc: 3, now: at(`2026-03-0${d}T03:00:00Z`) });
    }
    expect(await listing()).toEqual(['finance-2026-03-03.db', 'finance-2026-03-04.db', 'finance-2026-03-05.db']);
  });

  it('never throws: a failure is logged and returns null', async () => {
    const db = dbWithEntry();
    const blocker = join(dir, 'not-a-folder');
    await writeFile(blocker, 'x');
    const logs: string[] = [];
    const out = await runBackup({ db, dir: join(blocker, 'sub'), keep: 3, hourUtc: 3, log: (m) => logs.push(m) });
    expect(out).toBeNull();
    expect(logs[0]).toMatch(/^backup failed:/);
  });
});

describe('pruneBackups', () => {
  it('only touches finance-YYYY-MM-DD.db files and stale partials', async () => {
    for (const n of ['finance-2026-01-01.db', 'finance-2026-01-02.db', 'finance-2026-01-03.db', 'notes.txt', 'finance-old.db', 'finance.db', 'finance-2026-01-01.db.partial']) {
      await writeFile(join(dir, n), 'x');
    }
    const removed = await pruneBackups(dir, 2);
    expect(removed.sort()).toEqual(['finance-2026-01-01.db', 'finance-2026-01-01.db.partial']);
    expect(await listing()).toEqual(['finance-2026-01-02.db', 'finance-2026-01-03.db', 'finance-old.db', 'finance.db', 'notes.txt']);
  });

  it('keeps at least one even if keep is 0', async () => {
    await writeFile(join(dir, 'finance-2026-01-01.db'), 'x');
    await pruneBackups(dir, 0);
    expect(await listing()).toEqual(['finance-2026-01-01.db']);
  });
});

describe('startBackups', () => {
  function fakeTimers() {
    const calls: Array<{ fn: () => void; ms: number }> = [];
    const cleared: unknown[] = [];
    return {
      calls,
      cleared,
      setTimer: (fn: () => void, ms: number) => (calls.push({ fn, ms }), calls.length),
      clearTimer: (h: unknown) => void cleared.push(h),
    };
  }

  it('backs up at startup when today is missing, and schedules the next run at the set hour', async () => {
    const db = dbWithEntry();
    const t = fakeTimers();
    const job = startBackups({ db, dir, keep: 30, hourUtc: 3, now: at('2026-03-05T10:00:00Z'), ...t });
    await job.startup;
    expect(await listing()).toEqual(['finance-2026-03-05.db']);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.ms).toBe(17 * 3_600_000); // 10:00 → 03:00 next day
    await job.stop();
  });

  it('skips the startup backup when today already exists', async () => {
    const db = dbWithEntry();
    await writeFile(join(dir, 'finance-2026-03-05.db'), 'existing');
    const t = fakeTimers();
    const job = startBackups({ db, dir, keep: 30, hourUtc: 3, now: at('2026-03-05T10:00:00Z'), ...t });
    await job.startup;
    expect(await listing()).toEqual(['finance-2026-03-05.db']);
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(join(dir, 'finance-2026-03-05.db'), 'utf8')).toBe('existing');
    await job.stop();
  });

  it('when the timer fires it backs up for that day and re-arms', async () => {
    const db = dbWithEntry();
    const t = fakeTimers();
    let clock = '2026-03-05T10:00:00Z';
    const job = startBackups({ db, dir, keep: 30, hourUtc: 3, now: () => new Date(clock), ...t });
    await job.startup;
    clock = '2026-03-06T03:00:00Z';
    t.calls[0]!.fn();
    await job.stop().catch(() => {});
    expect(await listing()).toEqual(['finance-2026-03-05.db', 'finance-2026-03-06.db']);
    expect(t.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('stop() clears the timer and later firings do nothing more', async () => {
    const db = dbWithEntry();
    const t = fakeTimers();
    const job = startBackups({ db, dir, keep: 30, hourUtc: 3, now: at('2026-03-05T10:00:00Z'), ...t });
    await job.stop();
    expect(t.cleared).toEqual([1]);
    const before = t.calls.length;
    t.calls[0]!.fn(); // a stray firing after stop must not re-arm
    await new Promise((r) => setTimeout(r, 50));
    expect(t.calls.length).toBe(before);
  });

  it('a failing startup backup is logged and does not reject', async () => {
    const db = dbWithEntry();
    const blocker = join(dir, 'file');
    await writeFile(blocker, 'x');
    const logs: string[] = [];
    const job = startBackups({ db, dir: join(blocker, 'sub'), keep: 3, hourUtc: 3, log: (m) => logs.push(m), ...fakeTimers() });
    await expect(job.startup).resolves.toBeUndefined();
    expect(logs.some((l) => l.startsWith('backup failed'))).toBe(true);
    await job.stop();
  });
});

describe('copy before upgrading', () => {
  const withDir = async (fn: (dir: string) => Promise<void> | void) => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'fin-pre-'));
    try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  it('saves the old database before pending migrations, then upgrades', () => withDir(async (dir) => {
    const { default: Database } = await import('better-sqlite3');
    const { existsSync } = await import('node:fs');
    const { loadMigrations, migrate, openDb } = await import('../src/db/index.js');
    const path = join(dir, 'finance.db');
    const old = new Database(path);
    migrate(old, loadMigrations().slice(0, 4));
    old.prepare("INSERT INTO users (username, display_name, password_hash) VALUES ('me', 'Me', 'h')").run();
    old.close();

    const db = openDb(path, { snapshotDir: join(dir, 'backups'), today: '2026-12-17' });
    const n = loadMigrations().length;
    expect(db.pragma('user_version', { simple: true })).toBe(n);
    db.close();
    const copy = new Database(join(dir, 'backups', `finance-pre-v${n}-2026-12-17.db`), { readonly: true });
    expect(copy.pragma('user_version', { simple: true })).toBe(4); // the state before upgrading
    expect(copy.prepare('SELECT username FROM users').all()).toEqual([{ username: 'me' }]);
    copy.close();
    // up to date: no new copy
    openDb(path, { snapshotDir: join(dir, 'backups2'), today: '2026-12-18' }).close();
    expect(existsSync(join(dir, 'backups2'))).toBe(false);
  }));

  it('a brand-new database gets no copy (nothing to lose)', () => withDir(async (dir) => {
    const { existsSync } = await import('node:fs');
    const { openDb } = await import('../src/db/index.js');
    openDb(join(dir, 'new.db'), { snapshotDir: join(dir, 'backups') }).close();
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  }));

  it("if the copy can't be written, nothing is upgraded and the error says why", () => withDir(async (dir) => {
    const { default: Database } = await import('better-sqlite3');
    const { writeFileSync } = await import('node:fs');
    const { loadMigrations, migrate, openDb } = await import('../src/db/index.js');
    const path = join(dir, 'finance.db');
    const old = new Database(path);
    migrate(old, loadMigrations().slice(0, 4));
    old.close();
    writeFileSync(join(dir, 'not-a-dir'), 'x'); // a file where the folder should be
    expect(() => openDb(path, { snapshotDir: join(dir, 'not-a-dir') })).toThrow(/Couldn't save a copy of the database/);
    const still = new Database(path, { readonly: true });
    expect(still.pragma('user_version', { simple: true })).toBe(4);
    still.close();
  }));

  it('the nightly pruning never deletes these copies', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/backup.ts', import.meta.url), 'utf8');
    expect(/const BACKUP_RE = (\/.*\/);/.exec(src)?.[1]).toBe('/^finance-\\d{4}-\\d{2}-\\d{2}\\.db$/');
    expect(/^finance-\d{4}-\d{2}-\d{2}\.db$/.test('finance-pre-v5-2026-12-17.db')).toBe(false);
  });
});

describe('copy before upgrading: interrupted copies', () => {
  it('a half-written copy from a cut-short start is never mistaken for a finished one', async () => {
    const { default: Database } = await import('better-sqlite3');
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { loadMigrations, migrate, openDb } = await import('../src/db/index.js');
    const dir = mkdtempSync(join(tmpdir(), 'fin-pre-'));
    try {
      const path = join(dir, 'finance.db');
      const old = new Database(path);
      migrate(old, loadMigrations().slice(0, 4));
      old.prepare("INSERT INTO users (username, display_name, password_hash) VALUES ('me', 'Me', 'h')").run();
      old.close();
      const bk = join(dir, 'backups');
      mkdirSync(bk);
      const n = loadMigrations().length;
      const name = join(bk, `finance-pre-v${n}-2026-12-17.db`);
      writeFileSync(`${name}.partial`, 'garbage from a killed copy');
      openDb(path, { snapshotDir: bk, today: '2026-12-17' }).close();
      expect(existsSync(`${name}.partial`)).toBe(false);
      const copy = new Database(name, { readonly: true });
      expect(copy.pragma('user_version', { simple: true })).toBe(4);
      expect(copy.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
      copy.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a failed copy keeps SQLite's error code, so the startup hint can say how to fix it", async () => {
    const { default: Database } = await import('better-sqlite3');
    const { mkdtempSync, mkdirSync, chmodSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { loadMigrations, migrate, openDb } = await import('../src/db/index.js');
    const dir = mkdtempSync(join(tmpdir(), 'fin-pre-'));
    const bk = join(dir, 'backups');
    try {
      const path = join(dir, 'finance.db');
      const old = new Database(path);
      migrate(old, loadMigrations().slice(0, 4));
      old.close();
      mkdirSync(bk);
      chmodSync(bk, 0o555);
      let code: unknown;
      try { openDb(path, { snapshotDir: bk }); } catch (err) { code = (err as NodeJS.ErrnoException).code; }
      if (process.getuid?.() !== 0) expect(String(code)).toMatch(/CANTOPEN|READONLY|EACCES|IOERR/);
    } finally {
      chmodSync(bk, 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
