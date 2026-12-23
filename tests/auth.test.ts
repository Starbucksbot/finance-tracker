import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createAuthRepo } from '../src/db/repo.js';
import { attempt, cookieOf, csrfFrom, loginPage, makeApp, PASSWORD } from './helpers.js';

describe('login', () => {
  it('wrong password → 401 page with message', async () => {
    const { app } = makeApp();
    const { res } = await attempt(app, 'nope');
    expect(res.status).toBe(401);
    expect(res.text).toContain("That name or password isn&#39;t right");
  });

  it('right password → redirect + cookie HttpOnly; SameSite=Strict', async () => {
    const { app } = makeApp();
    const { res } = await attempt(app, PASSWORD);
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe('/');
    const c = cookieOf(res) ?? '';
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/SameSite=Strict/);
    expect(c).not.toMatch(/Secure/);
  });

  it('cookie is Secure in production (behind the https proxy)', async () => {
    const { app } = makeApp({ NODE_ENV: 'production' });
    const res = await request(app).get('/login').set('X-Forwarded-Proto', 'https');
    expect(cookieOf(res)).toMatch(/Secure/);
    expect(res.headers['strict-transport-security']).toBe('max-age=31536000');
  });

  it('rejects over-long passwords without hashing them', async () => {
    const { app } = makeApp();
    expect((await attempt(app, 'x'.repeat(201))).res.status).toBe(401);
  });

  it('session id changes on login; the old one stops working', async () => {
    const { app } = makeApp();
    const { cookie: before, token } = await loginPage(app);
    const res = await request(app).post('/login').set('Cookie', before).type('form').send({ _csrf: token, username: 'me', password: PASSWORD });
    const after = (cookieOf(res) ?? '').split(';')[0] as string;
    expect(after).not.toBe(before);
    expect((await request(app).get('/').set('Cookie', before)).status).toBe(302);
    expect((await request(app).get('/').set('Cookie', after)).status).toBe(200);
  });

  it('logout destroys the session', async () => {
    const { app } = makeApp();
    const { res } = await attempt(app, PASSWORD);
    const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
    const home = await request(app).get('/more').set('Cookie', cookie);
    const out = await request(app).post('/logout').set('Cookie', cookie).type('form').send({ _csrf: csrfFrom(home.text) });
    expect(out.status).toBe(302);
    expect((await request(app).get('/').set('Cookie', cookie)).status).toBe(302);
  });

  it('sessions survive a restart (stored in SQLite)', async () => {
    const { app, db } = makeApp();
    const { res } = await attempt(app, PASSWORD);
    const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
    const { app: app2 } = makeApp(); // fresh db would not know it…
    expect((await request(app2).get('/').set('Cookie', cookie)).status).toBe(302);
    expect(createAuthRepo(db).clearSessions()).toBe(1); // …but this db has exactly one
  });

  it('sessions expire', async () => {
    let t = Date.now();
    const { app } = makeApp({ SESSION_TTL_DAYS: '1' }, undefined, () => t);
    const { res } = await attempt(app, PASSWORD);
    const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
    expect((await request(app).get('/').set('Cookie', cookie)).status).toBe(200);
    t += 2 * 24 * 60 * 60 * 1000;
    expect((await request(app).get('/').set('Cookie', cookie)).status).toBe(302);
  });
});

describe('login wall', () => {
  it('no session → 302 /login', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/');
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe('/login');
  });
  it('htmx → 401 + HX-Redirect', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/').set('HX-Request', 'true');
    expect(res.status).toBe(401);
    expect(res.headers['hx-redirect']).toBe('/login');
  });
  it('/healthz and /login need no session', async () => {
    const { app } = makeApp();
    expect((await request(app).get('/healthz')).text).toBe('ok');
    expect((await request(app).get('/login')).status).toBe(200);
  });
});

describe('rate limits', () => {
  it('6th failure from one IP → 429; other IPs unaffected', async () => {
    const { app } = makeApp();
    for (let i = 0; i < 5; i++) expect((await attempt(app, 'bad', '9.9.9.9')).res.status).toBe(401);
    const blocked = await attempt(app, 'bad', '9.9.9.9');
    expect(blocked.res.status).toBe(429);
    expect(blocked.res.text).toContain('Too many attempts. Try again later.');
    expect((await attempt(app, 'bad', '8.8.8.8')).res.status).toBe(401);
  });

  it('a locked-out IP cannot get in even with the right password', async () => {
    const { app } = makeApp();
    for (let i = 0; i < 5; i++) await attempt(app, 'bad', '9.9.9.9');
    expect((await attempt(app, PASSWORD, '9.9.9.9')).res.status).toBe(429);
  });

  it('successful logins do not count', async () => {
    const { app } = makeApp();
    for (let i = 0; i < 8; i++) expect((await attempt(app, PASSWORD, '7.7.7.7')).res.status).toBe(302);
    expect((await attempt(app, 'bad', '7.7.7.7')).res.status).toBe(401);
  });

  it('21st failure overall → 429 for everyone', async () => {
    const { app } = makeApp();
    for (let i = 0; i < 20; i++) {
      expect((await attempt(app, 'bad', `10.0.${Math.floor(i / 4)}.${i % 4}`)).res.status).toBe(401);
    }
    expect((await attempt(app, 'bad', '10.9.9.9')).res.status).toBe(429);
    expect((await attempt(app, PASSWORD, '10.9.9.10')).res.status).toBe(429);
  });

  it('keys by the one trusted proxy hop: forged leading XFF entries are ignored', async () => {
    const { app } = makeApp();
    for (let i = 0; i < 5; i++) await attempt(app, 'bad', `forged-${i}, 6.6.6.6`);
    expect((await attempt(app, 'bad', 'another-fake, 6.6.6.6')).res.status).toBe(429);
  });
});

describe('trust proxy', () => {
  const probe = (app: import('express').Express) =>
    app.get('/__probe', (req, res) => res.json({ ip: req.ip, secure: req.secure }));

  it('uses the last X-Forwarded-For entry (one hop) and X-Forwarded-Proto', async () => {
    const { app } = makeApp({}, probe);
    const a = await request(app).get('/__probe').set('X-Forwarded-For', '1.2.3.4').set('X-Forwarded-Proto', 'https');
    expect(a.body).toEqual({ ip: '1.2.3.4', secure: true });
    const forged = await request(app).get('/__probe').set('X-Forwarded-For', '5.5.5.5, 1.2.3.4');
    expect(forged.body.ip).toBe('1.2.3.4');
    expect(forged.body.secure).toBe(false);
  });
  it('falls back to the socket peer without headers', async () => {
    const { app } = makeApp({}, probe);
    const res = await request(app).get('/__probe');
    expect(res.body.ip).toMatch(/127\.0\.0\.1|::1/);
  });
});

describe('CSRF', () => {
  it('POST /login without or with a wrong token → 403', async () => {
    const { app } = makeApp();
    const { cookie } = await loginPage(app);
    expect((await request(app).post('/login').set('Cookie', cookie).type('form').send({ password: PASSWORD })).status).toBe(403);
    expect((await request(app).post('/login').set('Cookie', cookie).type('form').send({ _csrf: 'f'.repeat(64), password: PASSWORD })).status).toBe(403);
    expect((await request(app).post('/login').type('form').send({ password: PASSWORD })).status).toBe(403);
  });

  it('authenticated POST needs the token; header form works too', async () => {
    const { app } = makeApp();
    const { res } = await attempt(app, PASSWORD);
    const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
    const token = csrfFrom((await request(app).get('/more').set('Cookie', cookie)).text);
    expect((await request(app).post('/logout').set('Cookie', cookie)).status).toBe(403);
    expect((await request(app).post('/logout').set('Cookie', cookie).set('X-CSRF-Token', 'bad')).status).toBe(403);
    expect((await request(app).post('/logout').set('Cookie', cookie).set('X-CSRF-Token', token)).status).toBe(302);
  });

  it('htmx header comes from the body attribute, not an inline script', async () => {
    const { app } = makeApp();
    const { res } = await attempt(app, PASSWORD);
    const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
    const html = (await request(app).get('/').set('Cookie', cookie)).text;
    expect(html).toMatch(/<body hx-headers='\{"X-CSRF-Token":"[0-9a-f]{64}"\}' data-push-sync>/);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });
});

describe('headers', () => {
  it('CSP, no-store and friends on login and on authenticated pages', async () => {
    const { app } = makeApp();
    const { res } = await attempt(app, PASSWORD);
    const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
    for (const r of [await request(app).get('/login'), await request(app).get('/').set('Cookie', cookie)]) {
      expect(r.headers['content-security-policy']).toBe(
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
      );
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['referrer-policy']).toBe('no-referrer');
      expect(r.headers['x-powered-by']).toBeUndefined();
    }
  });
  it('static assets are served with CSP too, and without a session', async () => {
    const { app } = makeApp();
    const r = await request(app).get('/app.css');
    expect(r.status).toBe(200);
    expect(r.headers['content-security-policy']).toBeDefined();
    expect(cookieOf(r)).toBeUndefined();
  });
  it('login does not log passwords, and logs the IP', async () => {
    const { app, logs } = makeApp();
    await attempt(app, 'secret-guess', '4.4.4.4');
    await attempt(app, PASSWORD, '4.4.4.4');
    expect(logs).toEqual(['login failed user=me ip=4.4.4.4', 'login ok user=me ip=4.4.4.4']);
    expect(logs.join(' ')).not.toContain('secret-guess');
  });
});
