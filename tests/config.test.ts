import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db/index.js';

const good = {
  APP_PASSWORD_HASH: '$2a$12$' + 'a'.repeat(53),
  SESSION_SECRET: 'x'.repeat(32),
};

describe('config', () => {
  it('applies defaults, including USD', () => {
    const c = loadConfig(good);
    expect(c.CURRENCY).toBe('USD');
    expect(c.PORT).toBe(5070);
  });
  it('fails fast on missing secrets', () => {
    expect(() => loadConfig({})).toThrow(/APP_PASSWORD_HASH/);
  });
  it('rejects short session secret and bad TZ', () => {
    expect(() => loadConfig({ ...good, SESSION_SECRET: 'short' })).toThrow(/SESSION_SECRET/);
    expect(() => loadConfig({ ...good, TZ: 'Mars/Base' })).toThrow(/TZ/);
  });
});

describe('/healthz', () => {
  it('returns ok without auth', async () => {
    const res = await request(createApp({ config: loadConfig(good), db: openDb(':memory:'), log: () => {} })).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.text).toBe('ok');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
