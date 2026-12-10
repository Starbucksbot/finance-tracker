import 'dotenv/config';
import { openDb } from '../src/db/index.js';
import { createRepo } from '../src/db/repo.js';

const db = openDb(process.env['DB_PATH'] ?? './data/finance.db');
const n = createRepo(db).clearSessions();
db.close();
console.log(`Signed out ${n} session(s).`);
