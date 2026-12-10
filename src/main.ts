import 'dotenv/config';
import { createApp } from './app.js';
import { startBackups } from './backup.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const db = openDb(config.DB_PATH);
const backups = startBackups({
  db,
  dir: config.BACKUP_DIR,
  keep: config.BACKUP_KEEP,
  hourUtc: config.BACKUP_HOUR_UTC,
  log: (m) => console.log(m),
});
const app = createApp({ config, db });
const server = app.listen(config.PORT, () => {
  console.log(`finance-tracker listening on :${config.PORT} (${config.NODE_ENV})`);
});

function shutdown(): void {
  server.close(() => {
    // Let a backup in progress finish before the database closes.
    void backups.stop().finally(() => {
      db.close();
      process.exit(0);
    });
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
