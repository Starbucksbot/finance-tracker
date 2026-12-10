import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from './db/index.js';

const BACKUP_RE = /^finance-\d{4}-\d{2}-\d{2}\.db$/;
const PARTIAL_RE = /^finance-\d{4}-\d{2}-\d{2}\.db\.partial$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface BackupOptions {
  db: Db;
  dir: string;
  /** How many dated backups to keep. */
  keep: number;
  /** Hour of day (UTC) for the nightly run. */
  hourUtc: number;
  log?: (msg: string) => void;
  /** Injectable for tests. */
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** finance-YYYY-MM-DD.db, using the UTC date. */
export function backupFileName(date: Date): string {
  return `finance-${date.toISOString().slice(0, 10)}.db`;
}

/** Milliseconds from `now` until the next HH:00 UTC (always in the future). */
export function msUntilNext(now: Date, hourUtc: number): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc);
  const t = next > now.getTime() ? next : next + DAY_MS;
  return t - now.getTime();
}

/** Delete all but the newest `keep` backups (and stale half-written files). Returns what it removed. */
export async function pruneBackups(dir: string, keep: number): Promise<string[]> {
  const names = await readdir(dir);
  const backups = names.filter((n) => BACKUP_RE.test(n)).sort().reverse(); // names sort by date
  const doomed = [...backups.slice(Math.max(keep, 1)), ...names.filter((n) => PARTIAL_RE.test(n))];
  for (const name of doomed) await rm(join(dir, name), { force: true });
  return doomed;
}

/**
 * One consistent copy of the live database (SQLite online backup — safe while the app runs).
 * Written under a temporary name and renamed, so a crash never leaves a broken "backup".
 * Never throws: failures are logged and null is returned.
 */
export async function runBackup(opts: BackupOptions): Promise<string | null> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => new Date());
  try {
    await mkdir(opts.dir, { recursive: true });
    const finalPath = join(opts.dir, backupFileName(now()));
    const tmpPath = `${finalPath}.partial`;
    await opts.db.backup(tmpPath);
    await rename(tmpPath, finalPath);
    const removed = await pruneBackups(opts.dir, opts.keep);
    log(`backup ok file=${finalPath} pruned=${removed.length}`);
    return finalPath;
  } catch (err) {
    log(`backup failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function exists(dir: string, name: string): Promise<boolean> {
  try {
    return (await readdir(dir)).includes(name);
  } catch {
    return false;
  }
}

export interface BackupJob {
  /** Resolves when the startup check (and backup, if needed) is done. */
  startup: Promise<void>;
  /** Stop scheduling and wait for any backup in progress. */
  stop(): Promise<void>;
}

/** Backs up at startup if today's file is missing, then every day at `hourUtc`. */
export function startBackups(opts: BackupOptions): BackupJob {
  const now = opts.now ?? (() => new Date());
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const t = setTimeout(fn, ms);
      t.unref();
      return t;
    });
  const clearTimer = opts.clearTimer ?? ((h: unknown): void => clearTimeout(h as NodeJS.Timeout));

  let stopped = false;
  let timer: unknown;
  let running: Promise<unknown> = Promise.resolve();

  const arm = (): void => {
    if (stopped) return;
    timer = setTimer(() => {
      running = runBackup(opts).finally(arm);
    }, msUntilNext(now(), opts.hourUtc));
  };

  const startup = (async (): Promise<void> => {
    if (!(await exists(opts.dir, backupFileName(now())))) {
      running = runBackup(opts);
      await running;
    }
  })();
  arm();

  return {
    startup,
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      await startup;
      await running;
    },
  };
}
