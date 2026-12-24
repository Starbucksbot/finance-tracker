import { openDb } from '../src/db/index.js';
import { createAuthRepo } from '../src/db/repo.js';

// Files this creates (a snapshot before an upgrade) are readable by their owner only.
process.umask(0o077);

const db = openDb(process.env['DB_PATH'] ?? './data/finance.db', {
  snapshotDir: process.env['BACKUP_DIR'] ?? './data/backups',
});
const n = createAuthRepo(db).clearSessions();
db.close();
console.log(`Signed out ${n} session(s).`);
