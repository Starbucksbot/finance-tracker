import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { LOGIN_LIMITS, loginLimiters, loginTokenValid, nameLimitKey, newLoginToken } from '../src/auth.js';
import { createAuthRepo } from '../src/db/repo.js';
import { addUser, attempt, cookieOf, csrfFrom, loginCookieOf, loginPage, makeApp, PASSWORD } from './helpers.js';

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

  it('in production the cookies are Secure, __Host- prefixed, Path=/ and have no Domain', async () => {
    const { app } = makeApp({ NODE_ENV: 'production' });
    const page = await request(app).get('/login').set('X-Forwarded-Proto', 'https');
    expect(page.headers['strict-transport-security']).toBe('max-age=31536000');
    const login = loginCookieOf(page) ?? '';
    expect(login).toMatch(/^__Host-finance-tracker\.login=/);
    const res = await request(app).post('/login').set('X-Forwarded-Proto', 'https')
      .set('Cookie', login.split(';')[0] as string).type('form')
      .send({ _csrf: csrfFrom(page.text), username: 'me', password: PASSWORD });
    expect(res.status).toBe(302);
    const sess = cookieOf(res) ?? '';
    for (const c of [login, sess]) {
      expect(c).toMatch(/; Secure/);
      expect(c).toMatch(/; Path=\//);
      expect(c).not.toMatch(/Domain=/i);
    }
    expect(sess).toMatch(/^__Host-finance-tracker\.sid=/);
  });

  it('outside production the cookie names have no prefix (http on a computer)', async () => {
    const { app } = makeApp();
    const { res } = await attempt(app, PASSWORD);
    expect(cookieOf(res)).toMatch(/^finance-tracker\.sid=/);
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

describe('rolling sessions', () => {
  it('every visit renews the cookie and the stored expiry: 30 days means 30 days unused', async () => {
    let t = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const { app, db } = makeApp({}, undefined, () => t);
    const { res } = await attempt(app, PASSWORD);
    const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
    const stored = () => (db.prepare('SELECT expires FROM sessions').get() as { expires: number }).expires;
    for (let i = 0; i < 3; i++) {
      t += 20 * day; // 60 days after signing in, used every 20 days
      const visit = await request(app).get('/').set('Cookie', cookie);
      expect(visit.status).toBe(200);
      const renewed = /Expires=([^;]+)/.exec(cookieOf(visit) ?? '')?.[1] as string;
      expect(new Date(renewed).getTime() - Date.now()).toBeGreaterThan(29 * day);
      expect(stored()).toBe(t + 30 * day);
    }
    t += 31 * day; // then unused for 31 days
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
  it('opening the login page stores no session (bots can\'t fill the table)', async () => {
    const { app, db } = makeApp();
    for (let i = 0; i < 30; i++) {
      const res = await request(app).get('/login');
      expect(cookieOf(res)).toBeUndefined();
      expect(loginCookieOf(res)).toMatch(/HttpOnly; SameSite=Strict/);
    }
    expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 0 });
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

  it('11th failure for one name (any case, from any IPs) → 429 for that name only', async () => {
    const { app, db } = makeApp();
    addUser(db, 'sam');
    for (let i = 0; i < 10; i++) {
      const name = i % 2 ? 'ME' : ' me ';
      expect((await attempt(app, 'bad', `10.1.${i}.1`, name)).res.status).toBe(401);
    }
    const blocked = await attempt(app, PASSWORD, '10.1.99.1', 'me');
    expect(blocked.res.status).toBe(429);
    expect(blocked.res.text).toContain('Too many attempts. Try again later.');
    // another person still gets in, from a fresh IP
    expect((await attempt(app, PASSWORD, '10.1.99.2', 'sam')).res.status).toBe(302);
  });

  it('an unknown name is limited the same way, with the same message', async () => {
    const { app } = makeApp();
    const known: number[] = [];
    const unknown: number[] = [];
    for (let i = 0; i < 11; i++) {
      known.push((await attempt(app, 'bad', `10.2.${i}.1`, 'me')).res.status);
      unknown.push((await attempt(app, 'bad', `10.3.${i}.1`, 'ghost')).res.status);
    }
    expect(known).toEqual([...Array(10).fill(401), 429]);
    expect(unknown).toEqual(known);
    const a = await attempt(app, 'bad', '10.2.50.1', 'me');
    const b = await attempt(app, 'bad', '10.3.50.1', 'ghost');
    const strip = (t: string) => t.replace(/[0-9a-f]{64,}/g, 'TOKEN').replace(/value="(me|ghost)"/, '');
    expect(strip(b.res.text)).toBe(strip(a.res.text));
  }, 30_000);

  it('a lockout of one person never blocks the others (no 20/hour lockout for everyone)', async () => {
    const { app, db } = makeApp();
    addUser(db, 'sam');
    for (let i = 0; i < 25; i++) await attempt(app, 'bad', `10.4.${i}.1`, `bot${i % 5}`);
    expect((await attempt(app, PASSWORD, '10.4.99.1', 'sam')).res.status).toBe(302);
    expect((await attempt(app, PASSWORD, '10.4.99.2', 'me')).res.status).toBe(302);
  }, 60_000);

  it('the limits are the owner\'s: 5/15 min per IP, 10/hour per name, 200/hour overall', () => {
    expect(LOGIN_LIMITS).toEqual({
      perIp: { limit: 5, windowMs: 900_000 },
      perName: { limit: 10, windowMs: 3_600_000 },
      global: { limit: 200, windowMs: 3_600_000 },
    });
    expect(nameLimitKey(' Me ')).toBe(nameLimitKey('me'));
    expect(nameLimitKey('me')).not.toBe(nameLimitKey('sam'));
    expect(nameLimitKey('Sunflower2024')).not.toContain('sunflower'); // hashed, never as typed
  });

  it('201st failure overall (every IP and name different) → 429', async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.urlencoded({ extended: false }));
    app.post('/login', ...loginLimiters((_req, res) => { res.status(429).send('limited'); }), (_req, res) => {
      res.status(401).send('wrong');
    });
    const statuses: number[] = [];
    for (let i = 0; i < 201; i++) {
      const res = await request(app).post('/login').set('X-Forwarded-For', `10.5.${Math.floor(i / 200)}.${i % 200}`)
        .type('form').send({ username: `name${i}`, password: 'x' });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 200).every((s) => s === 401)).toBe(true);
    expect(statuses[200]).toBe(429);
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

  it('POST /login needs the cookie and the form to carry the same, signed, unexpired token', async () => {
    const { app } = makeApp();
    const a = await loginPage(app);
    const b = await loginPage(app);
    const post = (cookie: string, token: string) =>
      request(app).post('/login').set('Cookie', cookie).type('form').send({ _csrf: token, username: 'me', password: PASSWORD });
    expect((await post(a.cookie, b.token)).status).toBe(403); // two real tokens, but not a pair
    const forged = 'a'.repeat(108);
    expect((await post(`finance-tracker.login=${forged}`, forged)).status).toBe(403); // not signed by us
    expect((await post(a.cookie, a.token)).status).toBe(302);
  });

  it('a login token expires after 2 hours and only verifies with this secret', () => {
    const t = Date.now();
    const token = newLoginToken('s'.repeat(40), t);
    expect(token).toMatch(/^[0-9a-f]{108}$/);
    expect(loginTokenValid('s'.repeat(40), token, t + 60_000)).toBe(true);
    expect(loginTokenValid('s'.repeat(40), token, t + 2 * 60 * 60 * 1000 + 1)).toBe(false);
    expect(loginTokenValid('t'.repeat(40), token, t)).toBe(false);
    expect(loginTokenValid('s'.repeat(40), token.slice(0, -1) + (token.endsWith('0') ? '1' : '0'), t)).toBe(false);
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
    expect(html).toMatch(/<body hx-headers='\{"X-CSRF-Token":"[0-9a-f]{64}"\}' data-push-sync[ >]/);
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
  it('a name that is not an account (maybe a password typed in the name box) is never logged', async () => {
    const { app, logs } = makeApp();
    await attempt(app, PASSWORD, '4.4.4.5', 'Sunflower2024');
    await attempt(app, 'x', '4.4.4.5', 'ghost');
    expect(logs).toEqual(['login failed user=? ip=4.4.4.5', 'login failed user=? ip=4.4.4.5']);
    expect(logs.join(' ').toLowerCase()).not.toContain('sunflower');
  });
});
