import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { parseAmount } from '../src/money.js';
import { isDate, isMonth } from '../src/months.js';
import { cookieOf, loginCookieOf, loginPage, makeApp, signIn } from './helpers.js';

describe('out-of-range months and dates', () => {
  it('isMonth / isDate reject years outside 1970–2100', () => {
    expect(isMonth('0000-01')).toBe(false);
    expect(isMonth('0202-05')).toBe(false);
    expect(isMonth('9999-12')).toBe(false);
    expect(isMonth('1970-01')).toBe(true);
    expect(isMonth('2100-12')).toBe(true);
    expect(isDate('0202-05-01')).toBe(false);
    expect(isDate('2026-02-28')).toBe(true);
  });

  it('weird ?month= values fall back to the current month instead of crashing', async () => {
    const { get } = await signIn();
    for (const path of ['/', '/entries', '/budgets', '/entries/new']) {
      for (const m of ['0000-01', '9999-12', '2026-13', 'x', '']) {
        const res = await get(`${path}?month=${m}`);
        expect(res.status, `${path}?month=${m}`).toBe(200);
      }
    }
  });

  it('export rejects absurd ranges', async () => {
    const { get } = await signIn();
    expect((await get('/export.csv?from=0000-01&to=2026-01')).status).toBe(400);
    expect((await get('/export?from=0000-01&to=9999-12')).status).toBe(200);
  });
});

describe('amounts typed on a phone', () => {
  it('accepts a leading decimal point', () => {
    expect(parseAmount('.50')).toBe(50);
    expect(parseAmount(',5')).toBe(50);
    expect(parseAmount('$.99')).toBe(99);
    expect(parseAmount('.')).toBeNull();
    expect(parseAmount('.005')).toBeNull();
  });
});

describe('error handling', () => {
  it('an oversized form body is a 413, not a 500', async () => {
    const { post, logs } = await signIn();
    const res = await post('/entries', { note: 'x'.repeat(20_000) });
    expect(res.status).toBe(413);
    expect(logs.some((l) => l.startsWith('error:'))).toBe(false);
  });

  it('a malformed body is a 4xx, not a 500', async () => {
    const { app } = makeApp();
    const { token, cookie } = await loginPage(app);
    const res = await request(app)
      .post('/login')
      .set('Cookie', cookie)
      .set('Content-Type', 'application/x-www-form-urlencoded; charset=latin-9000')
      .send(`_csrf=${token}&password=x`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe('sessions from strangers', () => {
  it('just opening the login page makes no session, only a short-lived signed token cookie', async () => {
    const { app, db } = makeApp();
    const { res } = await loginPage(app);
    expect(cookieOf(res)).toBeUndefined();
    const expires = /Expires=([^;]+)/.exec(loginCookieOf(res) ?? '')?.[1];
    expect(expires).toBeDefined();
    const ms = new Date(expires as string).getTime() - Date.now();
    expect(ms).toBeLessThanOrEqual(2 * 60 * 60 * 1000 + 5000);
    expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 0 });
  });

  it('signing in still gives the full 30-day session', async () => {
    const { cookie } = await signIn();
    expect(cookie).toBeDefined();
    const { app } = makeApp();
    const { token, cookie: c } = await loginPage(app);
    const res = await request(app).post('/login').set('Cookie', c).type('form')
      .send({ _csrf: token, username: 'me', password: 'correct horse battery' });
    const exp = /Expires=([^;]+)/.exec(cookieOf(res) ?? '')?.[1] as string;
    const days = (new Date(exp).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29);
  });
});

describe('extra headers', () => {
  it('keeps the site out of search engines and other origins', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/login');
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['permissions-policy']).toContain('camera=()');
    const robots = await request(app).get('/robots.txt');
    expect(robots.status).toBe(200);
    expect(robots.text).toContain('Disallow: /');
  });

  it('serves a web app manifest for Add to Home Screen', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/manifest.webmanifest');
    expect(res.status).toBe(200);
    const m = JSON.parse(res.text) as { display: string; icons: unknown[] };
    expect(m.display).toBe('standalone');
    expect(m.icons.length).toBeGreaterThan(0);
  });
});

describe('overview percentages', () => {
  it('a tiny share of spending reads "<1%", never "0%"', async () => {
    const { db, get } = await signIn();
    const cat = (n: string) => (db.prepare('SELECT id FROM categories WHERE name = ?').get(n) as { id: number }).id;
    const ins = db.prepare(
      'INSERT INTO entries (user_id, kind, date, amount_cents, category_id) SELECT user_id, kind, ?, ?, id FROM categories WHERE id = ?',
    );
    ins.run('2026-03-02', 1_000_000, cat('Rent'));
    ins.run('2026-03-03', 100, cat('Groceries'));
    const html = (await get('/?month=2026-03')).text;
    expect(html).toContain('&lt;1%');
    expect(html).not.toMatch(/<em>0%<\/em>/);
  });
});
