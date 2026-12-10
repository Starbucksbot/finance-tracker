import 'dotenv/config';
import { createApp } from './app.js';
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
const app = createApp({ config, db });
const server = app.listen(config.PORT, () => {
  console.log(`finance-tracker listening on :${config.PORT} (${config.NODE_ENV})`);
});

function shutdown(): void {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
