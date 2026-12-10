import express from 'express';
import type { Config } from './config.js';

export function createApp(_config: Config): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => {
    res.type('text/plain').send('ok');
  });
  return app;
}
