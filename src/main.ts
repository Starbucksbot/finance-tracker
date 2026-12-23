import { createApp } from './app.js';
import { startBackups } from './backup.js';
import { loadConfig, type Config } from './config.js';
import { openDb, type Db } from './db/index.js';
import { createNotifier } from './notifier.js';

/** How long a stop may take before we exit anyway (Docker sends SIGKILL after 10 s). */
const SHUTDOWN_TIMEOUT_MS = 8000;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  fail((err as Error).message);
}

let db: Db;
try {
  db = openDb(config.DB_PATH, { snapshotDir: config.BACKUP_DIR });
} catch (err) {
  const e = err as NodeJS.ErrnoException;
  const hint = /EACCES|EPERM|CANTOPEN|READONLY|IOERR|FULL/.test(`${e.code ?? ''} ${e.message}`)
    ? `\n  The app runs as user id 1000 and needs to write to ${config.DB_PATH} and ${config.BACKUP_DIR}.` +
      '\n  On the server run: sudo chown -R 1000:1000 data   (and check the disk isn\'t full: df -h)'
    : '';
  fail(`Cannot open the database at ${config.DB_PATH}: ${e.message}${hint}`);
}

process.on('uncaughtException', (err) => {
  console.error(`fatal: ${err.stack ?? err.message}`);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  console.error(`error: unhandled rejection: ${msg}`);
});

const backups = startBackups({
  db,
  dir: config.BACKUP_DIR,
  keep: config.BACKUP_KEEP,
  hourUtc: config.BACKUP_HOUR_UTC,
  log: (m) => console.log(m),
});
// Push notifications: every 5 minutes (repeating entries, badges, reminders, alerts).
const notifier = createNotifier({ db, config, log: (m) => console.log(m) });
notifier.start();
const app = createApp({ config, db, notifier });
const server = app.listen(config.PORT, () => {
  console.log(`finance-tracker listening on :${config.PORT} (${config.NODE_ENV})`);
});
server.on('error', (err: NodeJS.ErrnoException) => {
  fail(err.code === 'EADDRINUSE' ? `Port ${config.PORT} is already in use.` : `Server error: ${err.message}`);
});

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);
  setTimeout(() => {
    console.error('shutdown took too long, exiting');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();
  server.close(() => {
    // Let a backup in progress finish before the database closes.
    void Promise.allSettled([backups.stop(), notifier.stop()]).finally(() => {
      db.close();
      process.exit(0);
    });
  });
  server.closeIdleConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
