import Database from 'better-sqlite3';
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
  BACKUP_MAX_AGE_MS,
  backupProblem,
  newBackupStatus,
  newestBackupTime,
  runBackup,
  startBackups,
} from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { DatabaseVersionError, loadMigrations, migrate, openDb } from '../src/db/index.js';
import { addUser, makeApp } from './helpers.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'finance-ops-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const mode = async (p: string): Promise<number> => (await stat(p)).mode & 0o777;
const noTimers = { setTimer: () => 0, clearTimer: () => {} };

describe('/healthz', () => {
  const config = loadConfig({ NODE_ENV: 'test', SESSION_SECRET: 's'.repeat(40) });

  it('runs a query: a closed database answers 503 without any data', async () => {
    const db = openDb(':memory:');
    const logs: string[] = [];
    const app = createApp({ config, db, log: (m) => logs.push(m), failDelayMs: 0 });
    expect((await request(app).get('/healthz')).text).toBe('ok');
    db.close();
    const res = await request(app).get('/healthz');
    expect(res.status).toBe(503);
    expect(res.text).toBe('database unavailable');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(logs.some((l) => l.startsWith('error: healthz'))).toBe(true);
  });

  it('turns 503 when backups have a problem, and back to ok when they work again', async () => {
    let problem: string | null = 'backup failed';
    const app = createApp({ config, db: openDb(':memory:'), log: () => {}, failDelayMs: 0, backupProblem: () => problem });
    const bad = await request(app).get('/healthz');
    expect([bad.status, bad.text]).toEqual([503, 'backup failed']);
    problem = null;
    const good = await request(app).get('/healthz');
    expect([good.status, good.text]).toEqual([200, 'ok']);
  });
});

describe('backup status', () => {
  const t0 = new Date('2026-03-05T03:00:00Z');
  const hours = (h: number) => new Date(t0.getTime() + h * 3_600_000);

  it('healthy right after a good backup; overdue after 48 h without one', () => {
    const s = newBackupStatus(t0);
    expect(backupProblem(s, hours(1))).toBeNull(); // just started, nothing known yet
    expect(backupProblem(s, hours(49))).toBe('backup overdue'); // still nothing after 2 days
    s.lastOkAt = hours(24);
    expect(backupProblem(s, hours(60))).toBeNull();
    expect(backupProblem(s, hours(24 + 49))).toBe('backup overdue');
    expect(BACKUP_MAX_AGE_MS).toBe(48 * 3_600_000);
  });

  it('a failure is unhealthy until a later backup works', () => {
    const s = newBackupStatus(t0);
    s.lastOkAt = hours(0);
    s.lastFailedAt = hours(24);
    expect(backupProblem(s, hours(25))).toBe('backup failed');
    s.lastOkAt = hours(26);
    expect(backupProblem(s, hours(27))).toBeNull();
  });

  it('runBackup records success and failure, and reports failures loudly on the error log', async () => {
    const db = openDb(':memory:');
    addUser(db, 'me');
    const status = newBackupStatus(t0);
    const logs: string[] = [];
    const errors: string[] = [];
    const opts = { db, keep: 3, hourUtc: 3, status, now: () => hours(1), log: (m: string) => logs.push(m), logError: (m: string) => errors.push(m) };
    expect(await runBackup({ ...opts, dir })).not.toBeNull();
    expect(status.lastOkAt).toEqual(hours(1));
    expect(errors).toEqual([]);

    const blocker = join(dir, 'not-a-dir');
    await writeFile(blocker, 'x');
    expect(await runBackup({ ...opts, dir: join(blocker, 'sub'), now: () => hours(2) })).toBeNull();
    expect(status.lastFailedAt).toEqual(hours(2));
    expect(status.lastError).toBeTruthy();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^backup failed: .*BACKUP FAILED/);
    expect(backupProblem(status, hours(3))).toBe('backup failed');
  });

  it('at startup, the newest backup already on disk counts as the last good one', async () => {
    const db = openDb(':memory:');
    const old = join(dir, 'finance-2026-03-04.db');
    await writeFile(old, 'x');
    await writeFile(join(dir, 'finance-pre-v9-2026-03-01.db'), 'x'); // snapshots don't count
    const when = new Date('2026-03-04T03:00:00Z');
    await utimes(old, when, when);
    expect(await newestBackupTime(dir)).toEqual(when);
    expect(await newestBackupTime(join(dir, 'missing'))).toBeNull();
    // today's file exists already → no backup now, but the status knows the last one
    await writeFile(join(dir, 'finance-2026-03-05.db'), 'x');
    const today = new Date('2026-03-05T02:00:00Z');
    await utimes(join(dir, 'finance-2026-03-05.db'), today, today);
    const job = startBackups({ db, dir, keep: 30, hourUtc: 3, now: () => hours(1), ...noTimers });
    await job.startup;
    expect(job.status.lastOkAt).toEqual(today);
    expect(backupProblem(job.status, hours(2))).toBeNull();
    await job.stop();
  });
});

describe('file permissions', () => {
  it('backups and their folder are owner-only', async () => {
    const db = openDb(':memory:');
    const sub = join(dir, 'backups');
    const path = await runBackup({ db, dir: sub, keep: 3, hourUtc: 3 });
    expect(await mode(path as string)).toBe(0o600);
    expect(await mode(sub)).toBe(0o700);
  });

  it('the database, its WAL files and the pre-upgrade snapshot are owner-only', async () => {
    // a database one version behind: opening it upgrades it and saves a snapshot first
    const path = join(dir, 'finance.db');
    const raw = new Database(path);
    migrate(raw, loadMigrations().slice(0, -1));
    raw.close();
    const snapDir = join(dir, 'backups');
    openDb(path, { snapshotDir: snapDir, today: '2026-03-05' }).close();
    const snaps = await readdir(snapDir);
    expect(snaps).toEqual([`finance-pre-v${loadMigrations().length}-2026-03-05.db`]);
    expect(await mode(join(snapDir, snaps[0] as string))).toBe(0o600);
    expect(await mode(snapDir)).toBe(0o700);

    const db = openDb(join(dir, 'fresh', 'finance.db'));
    db.prepare('CREATE TABLE IF NOT EXISTS t (x)').run();
    for (const f of ['finance.db', 'finance.db-wal', 'finance.db-shm']) {
      expect(await mode(join(dir, 'fresh', f))).toBe(0o600);
    }
    expect(await mode(join(dir, 'fresh'))).toBe(0o700);
    db.close();
  });
});

describe('database versions', () => {
  it('refuses to open a database upgraded by a newer version, and changes nothing', () => {
    const n = loadMigrations().length;
    const path = join(dir, 'finance.db');
    openDb(path).close();
    const raw = new Database(path);
    raw.pragma(`user_version = ${n + 1}`);
    raw.close();
    let err: unknown;
    try {
      openDb(path, { snapshotDir: join(dir, 'backups') });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DatabaseVersionError);
    const e = err as DatabaseVersionError;
    expect(e.kind).toBe('newer');
    expect(e.message).toContain(`database v${n + 1}; this version knows up to v${n}`);
    expect(e.message).toContain(`finance-pre-v<N>-*.db files with N from v${n + 1} to v${n + 1}, the one with the lowest N`);
    expect(e.message).not.toMatch(/chown|Cannot open/);
    const after = new Database(path);
    expect(after.pragma('user_version', { simple: true })).toBe(n + 1);
    after.close();
  });

  it('after a jump of several versions, the message points at the lowest copy above what this build knows', () => {
    const n = loadMigrations().length;
    const path = join(dir, 'finance.db');
    openDb(path).close();
    const raw = new Database(path);
    raw.pragma(`user_version = ${n + 3}`);
    raw.close();
    let err: unknown;
    try {
      openDb(path);
    } catch (e) {
      err = e;
    }
    const e = err as DatabaseVersionError;
    expect(e.kind).toBe('newer');
    // a newer build names its copy after the version it upgraded to, which may be above n + 1
    expect(e.message).toContain(`N from v${n + 1} to v${n + 3}, the one with the lowest N`);
    expect(e.message).not.toContain(`finance-pre-v${n + 1}-*`);
  });

  it('a failing migration says which version failed, that nothing changed, and how to go back', () => {
    const db = new Database(':memory:');
    const good = loadMigrations().slice(0, 2);
    let err: unknown;
    try {
      migrate(db, [...good, 'CREATE TABLE oops (x); SELECT * FROM no_such_table;']);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DatabaseVersionError);
    const e = err as DatabaseVersionError;
    expect(e.kind).toBe('failed');
    expect(e.message).toMatch(/^Upgrading the database to v3 failed: .*no_such_table/);
    expect(e.message).toContain('left at v2');
    expect(e.message).toContain('Undo an update');
    expect(db.pragma('user_version', { simple: true })).toBe(2);
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'oops'").get()).toEqual({ n: 0 });
  });

  it('every migration is marked frozen (none may be amended after it ships)', async () => {
    const src = await readFile(join(process.cwd(), 'src/db/index.ts'), 'utf8');
    expect(src).not.toMatch(/may amend/);
    expect(src).toMatch(/every\s+\*\s+migration here is frozen/);
  });
});

describe('app wiring', () => {
  it('without a backup job (tests, tools) /healthz only checks the database', async () => {
    const { app } = makeApp();
    expect((await request(app).get('/healthz')).text).toBe('ok');
  });
});
