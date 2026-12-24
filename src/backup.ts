import { chmod, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from './db/index.js';

const BACKUP_RE = /^finance-\d{4}-\d{2}-\d{2}\.db$/;
const PARTIAL_RE = /^finance-\d{4}-\d{2}-\d{2}\.db\.partial$/;
const DAY_MS = 24 * 60 * 60 * 1000;
/** /healthz reports unhealthy when the newest good backup is older than this. */
export const BACKUP_MAX_AGE_MS = 48 * 60 * 60 * 1000;

/**
 * What the backup job last did, kept in memory. `/healthz` reads it, so a backup that keeps
 * failing turns the container `unhealthy` in `docker compose ps` instead of only showing up in
 * a log nobody reads.
 */
export interface BackupStatus {
  /** When the job started (the clock for "overdue" until a first backup is known). */
  startedAt: Date;
  /** The newest good backup: one made by this process, or the newest file found at startup. */
  lastOkAt: Date | null;
  lastFailedAt: Date | null;
  lastError: string | null;
}

export function newBackupStatus(now: Date): BackupStatus {
  return { startedAt: now, lastOkAt: null, lastFailedAt: null, lastError: null };
}

/** Why backups aren't healthy, or null when they are. Never includes any data. */
export function backupProblem(status: BackupStatus, now: Date, maxAgeMs = BACKUP_MAX_AGE_MS): string | null {
  const { lastOkAt, lastFailedAt } = status;
  if (lastFailedAt && (!lastOkAt || lastFailedAt.getTime() >= lastOkAt.getTime())) return 'backup failed';
  const since = (lastOkAt ?? status.startedAt).getTime();
  return now.getTime() - since > maxAgeMs ? 'backup overdue' : null;
}

export interface BackupOptions {
  db: Db;
  dir: string;
  /** How many dated backups to keep. */
  keep: number;
  /** Hour of day (UTC) for the nightly run. */
  hourUtc: number;
  log?: (msg: string) => void;
  /** Failures go here (main.ts: stderr). Default: `log`. */
  logError?: (msg: string) => void;
  /** Updated after every run (see BackupStatus). */
  status?: BackupStatus;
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
  const logError = opts.logError ?? log;
  const now = opts.now ?? (() => new Date());
  try {
    // Owner-only: the copies hold everyone's money data and password hashes.
    await mkdir(opts.dir, { recursive: true, mode: 0o700 });
    const finalPath = join(opts.dir, backupFileName(now()));
    const tmpPath = `${finalPath}.partial`;
    await opts.db.backup(tmpPath);
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, finalPath);
    const removed = await pruneBackups(opts.dir, opts.keep);
    if (opts.status) opts.status.lastOkAt = now();
    log(`backup ok file=${finalPath} pruned=${removed.length}`);
    return finalPath;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (opts.status) {
      opts.status.lastFailedAt = now();
      opts.status.lastError = message;
    }
    logError(`backup failed: ${message} (BACKUP FAILED: /healthz reports unhealthy until a backup works again)`);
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

/** When the newest dated backup in `dir` was written, or null if there is none. */
export async function newestBackupTime(dir: string): Promise<Date | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const newest = names.filter((n) => BACKUP_RE.test(n)).sort().at(-1);
  if (!newest) return null;
  try {
    return (await stat(join(dir, newest))).mtime;
  } catch {
    return null;
  }
}

export interface BackupJob {
  /** What the job last did (for /healthz). */
  status: BackupStatus;
  /** Resolves when the startup check (and backup, if needed) is done. */
  startup: Promise<void>;
  /** Stop scheduling and wait for any backup in progress. */
  stop(): Promise<void>;
}

/** Backs up at startup if today's file is missing, then every day at `hourUtc`. */
export function startBackups(options: BackupOptions): BackupJob {
  const now = options.now ?? (() => new Date());
  const status = options.status ?? newBackupStatus(now());
  const opts: BackupOptions = { ...options, status };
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
    status.lastOkAt ??= await newestBackupTime(opts.dir);
    if (!(await exists(opts.dir, backupFileName(now())))) {
      running = runBackup(opts);
      await running;
    }
  })();
  arm();

  return {
    status,
    startup,
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      await startup;
      await running;
    },
  };
}
