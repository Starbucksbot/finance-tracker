import bcrypt from 'bcryptjs';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { loadMigrations, migrate, openDb } from '../src/db/index.js';
import { createAuthRepo } from '../src/db/repo.js';
import { attempt, cookieOf, csrfFrom, makeApp, PASSWORD, USERNAME } from './helpers.js';
import type express from 'express';

const TEMP = 'temporary-pass-1';
const MINE = 'my own sentence';

/** An app with "me" (normal) and "sam" on a temporary password. */
function setup() {
  const ctx = makeApp();
  const auth = createAuthRepo(ctx.db);
  const r = auth.createUser({ username: 'sam', displayName: 'Sam', passwordHash: bcrypt.hashSync(TEMP, 4), mustChangePassword: true });
  if (!r.ok) throw new Error('dup');
  return { ...ctx, auth, samId: r.id };
}

/** Sign in; returns the cookie, the page the login sent us to, and a CSRF token from it. */
async function device(app: express.Express, username: string, password: string) {
  const { res } = await attempt(app, password, undefined, username);
  expect(res.status).toBe(302);
  const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
  const landing = res.headers['location'] as string;
  const page = await request(app).get(landing === '/' ? '/more' : landing).set('Cookie', cookie);
  const token = csrfFrom(page.text);
  const get = (url: string) => request(app).get(url).set('Cookie', cookie);
  const post = (url: string, body: Record<string, string>) =>
    request(app).post(url).set('Cookie', cookie).type('form').send({ _csrf: token, ...body });
  return { cookie, landing, token, get, post };
}

const newCookie = (res: request.Response): string => (cookieOf(res) ?? '').split(';')[0] as string;
const mustChange = (ctx: ReturnType<typeof setup>, id: number) => ctx.auth.getUser(id)?.mustChangePassword;

describe('temporary password: choose your own at first sign-in', () => {
  it('signing in with it lands on the choose-password page', async () => {
    const h = setup();
    const sam = await device(h.app, 'sam', TEMP);
    expect(sam.landing).toBe('/password');
    const page = await sam.get('/password');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Hi Sam, choose your password');
    expect(page.text).not.toContain('name="current"');
    expect(page.text).toContain('autocomplete="new-password"');
    expect(page.text).not.toContain('class="tabbar"');
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['content-security-policy']).toContain("script-src 'self'");
  });

  it('every other page sends them back there, htmx included, and nothing is saved', async () => {
    const h = setup();
    const sam = await device(h.app, 'sam', TEMP);
    for (const url of ['/', '/entries', '/budgets', '/categories', '/more', '/export', '/export.csv?from=2026-01&to=2026-01', '/nope']) {
      const res = await sam.get(url);
      expect(res.status, url).toBe(302);
      expect(res.headers['location'], url).toBe('/password');
    }
    const hx = await sam.get('/entries').set('HX-Request', 'true');
    expect(hx.status).toBe(403);
    expect(hx.headers['hx-redirect']).toBe('/password');
    const cat = h.db.prepare("SELECT id FROM categories WHERE user_id = ? AND name = 'Rent'").get(h.samId) as { id: number };
    const add = await sam.post('/entries', { type: 'expense', amount: '5', date: '2026-03-10', categoryId: String(cat.id), month: '2026-03' });
    expect(add.status).toBe(302);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 0 });
  });

  it('rejects short, too long, mismatched, or the same-as-temporary passwords', async () => {
    const h = setup();
    const sam = await device(h.app, 'sam', TEMP);
    const cases: Array<[Record<string, string>, string]> = [
      [{ password: 'short', confirm: 'short' }, 'Use 8 to 200 characters.'],
      [{ password: 'x'.repeat(201), confirm: 'x'.repeat(201) }, 'Use 8 to 200 characters.'],
      [{ password: MINE, confirm: 'my own sentense' }, 'The two new passwords don&#39;t match.'],
      [{ password: TEMP, confirm: TEMP }, 'Pick a different password from the temporary one.'],
      [{}, 'Use 8 to 200 characters.'],
    ];
    for (const [body, message] of cases) {
      const res = await sam.post('/password', body);
      expect(res.status, message).toBe(400);
      expect(res.text).toContain(message);
      expect(res.text).not.toContain(MINE); // never echoed back
    }
    expect(mustChange(h, h.samId)).toBe(true);
  });

  it('a good one: saves it, keeps this device signed in, opens the app', async () => {
    const h = setup();
    const sam = await device(h.app, 'sam', TEMP);
    const res = await sam.post('/password', { password: MINE, confirm: MINE });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/');
    const fresh = newCookie(res);
    expect(fresh).toMatch(/^finance-tracker\.sid=/);
    expect(fresh).not.toBe(sam.cookie);
    expect((await request(h.app).get('/').set('Cookie', fresh)).status).toBe(200);
    expect((await sam.get('/')).status).toBe(302); // the old session id is gone
    expect(mustChange(h, h.samId)).toBe(false);

    expect((await attempt(h.app, TEMP, undefined, 'sam')).res.status).toBe(401);
    const again = await attempt(h.app, MINE, undefined, 'sam');
    expect(again.res.headers['location']).toBe('/');
  });

  it("signs out sam's other devices, and nobody else", async () => {
    const h = setup();
    const phone = await device(h.app, 'sam', TEMP);
    const laptop = await device(h.app, 'sam', TEMP);
    const me = await device(h.app, USERNAME, PASSWORD);
    expect((await phone.post('/password', { password: MINE, confirm: MINE })).status).toBe(303);
    const l = await laptop.get('/password');
    expect(l.status).toBe(302);
    expect(l.headers['location']).toBe('/login');
    expect((await me.get('/')).status).toBe(200);
  });

  it('needs the CSRF token', async () => {
    const h = setup();
    const sam = await device(h.app, 'sam', TEMP);
    const res = await request(h.app).post('/password').set('Cookie', sam.cookie).type('form')
      .send({ password: MINE, confirm: MINE });
    expect(res.status).toBe(403);
    expect(mustChange(h, h.samId)).toBe(true);
  });

  it('can sign out from the choose-password page', async () => {
    const h = setup();
    const sam = await device(h.app, 'sam', TEMP);
    const res = await sam.post('/logout', {});
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe('/login');
    expect((await sam.get('/password')).headers['location']).toBe('/login');
  });

  it('without a session, /password goes to the login page', async () => {
    const h = setup();
    const res = await request(h.app).get('/password');
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe('/login');
  });
});

describe('change password from More', () => {
  it('More links to it; the page asks for the current password', async () => {
    const h = setup();
    const me = await device(h.app, USERNAME, PASSWORD);
    expect((await me.get('/more')).text).toContain('href="/password"');
    const page = await me.get('/password');
    expect(page.status).toBe(200);
    expect(page.text).toContain('<h1>Change password</h1>');
    expect(page.text).toContain('name="current"');
    expect(page.text).toContain('class="tabbar"');
  });

  it('wrong current password → 401, nothing changes', async () => {
    const h = setup();
    const me = await device(h.app, USERNAME, PASSWORD);
    const res = await me.post('/password', { current: 'not it at all', password: MINE, confirm: MINE });
    expect(res.status).toBe(401);
    expect(res.text).toContain('That isn&#39;t your current password.');
    expect((await attempt(h.app, PASSWORD)).res.status).toBe(302);
  });

  it('right current password → changed; this device stays, the others are signed out', async () => {
    const h = setup();
    const phone = await device(h.app, USERNAME, PASSWORD);
    const laptop = await device(h.app, USERNAME, PASSWORD);
    const res = await phone.post('/password', { current: PASSWORD, password: MINE, confirm: MINE });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/password?done=1');
    const done = await request(h.app).get('/password?done=1').set('Cookie', newCookie(res));
    expect(done.status).toBe(200);
    expect(done.text).toContain('Password changed. Other devices are signed out.');
    expect((await laptop.get('/')).status).toBe(302);
    expect((await attempt(h.app, PASSWORD)).res.status).toBe(401);
    expect((await attempt(h.app, MINE)).res.status).toBe(302);
  });

  it('the new one has to differ from the current one', async () => {
    const h = setup();
    const me = await device(h.app, USERNAME, PASSWORD);
    const res = await me.post('/password', { current: PASSWORD, password: PASSWORD, confirm: PASSWORD });
    expect(res.status).toBe(400);
    expect(res.text).toContain('That&#39;s the password you have now.');
  });

  it('5 wrong current passwords → locked for a while, even with the right one', async () => {
    const h = setup();
    const me = await device(h.app, USERNAME, PASSWORD);
    for (let i = 0; i < 5; i++) {
      expect((await me.post('/password', { current: `guess-${i}-xx`, password: MINE, confirm: MINE })).status).toBe(401);
    }
    const blocked = await me.post('/password', { current: PASSWORD, password: MINE, confirm: MINE });
    expect(blocked.status).toBe(429);
    expect(blocked.text).toContain('Too many attempts. Try again later.');
    expect((await attempt(h.app, PASSWORD)).res.status).toBe(302); // unchanged
  });

  it("typos in the new password don't count toward the lock", async () => {
    const h = setup();
    const me = await device(h.app, USERNAME, PASSWORD);
    for (let i = 0; i < 7; i++) {
      expect((await me.post('/password', { current: PASSWORD, password: MINE, confirm: 'typo typo typo' })).status).toBe(400);
    }
    expect((await me.post('/password', { current: PASSWORD, password: MINE, confirm: MINE })).status).toBe(303);
  });

  it('one person hitting the lock does not lock anyone else', async () => {
    const h = setup();
    const me = await device(h.app, USERNAME, PASSWORD);
    for (let i = 0; i < 6; i++) await me.post('/password', { current: `guess-${i}-xx`, password: MINE, confirm: MINE });
    const sam = await device(h.app, 'sam', TEMP);
    expect((await sam.post('/password', { password: MINE, confirm: MINE })).status).toBe(303);
  });

  it('logs the change with name and IP, never a password', async () => {
    const h = setup();
    const me = await device(h.app, USERNAME, PASSWORD);
    await me.post('/password', { current: 'wrong-current-1', password: MINE, confirm: MINE });
    await me.post('/password', { current: PASSWORD, password: MINE, confirm: MINE });
    const lines = h.logs.filter((l) => l.startsWith('password'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^password change failed \(wrong current password\) user=me ip=/);
    expect(lines[1]).toMatch(/^password changed user=me ip=/);
    const all = h.logs.join('\n');
    for (const secret of [PASSWORD, MINE, 'wrong-current-1']) expect(all).not.toContain(secret);
  });
});

describe('repo: temporary passwords', () => {
  it('setPasswordHash sets or clears the flag and signs the person out', () => {
    const db = openDb(':memory:');
    const auth = createAuthRepo(db);
    const r = auth.createUser({ username: 'jo', displayName: 'Jo', passwordHash: 'h' });
    if (!r.ok) throw new Error('dup');
    expect(auth.getUser(r.id)?.mustChangePassword).toBe(false);
    auth.setSession('s1', JSON.stringify({ userId: r.id }), Date.now() + 60_000);
    auth.setPasswordHash(r.id, 'h2', { temporary: true });
    expect(auth.getUser(r.id)?.mustChangePassword).toBe(true);
    expect(auth.getSession('s1', Date.now())).toBeUndefined();
    expect(auth.listUsers()).toEqual([{ username: 'jo', displayName: 'Jo', entries: 0, mustChangePassword: true }]);
    auth.setPasswordHash(r.id, 'h3');
    expect(auth.getUser(r.id)?.mustChangePassword).toBe(false);
  });

  it('migration 4 keeps existing accounts on their own passwords', () => {
    const db = new Database(':memory:');
    migrate(db, loadMigrations().slice(0, 3));
    db.prepare("INSERT INTO users (username, display_name, password_hash) VALUES ('old', 'Old', 'h')").run();
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(loadMigrations().length);
    expect(createAuthRepo(db).getUserByUsername('old')?.mustChangePassword).toBe(false);
    expect(() => db.prepare("UPDATE users SET must_change_password = 2 WHERE username = 'old'").run()).toThrow();
  });
});

describe('error markup', () => {
  it('login and password pages mark the bad field for screen readers', async () => {
    const h = setup();
    const login = (await attempt(h.app, 'nope')).res.text;
    expect(login).toMatch(/<input id="password"[^>]* aria-invalid="true" aria-describedby="login-error">/);
    expect(login).not.toContain('&#34;');
    const me = await device(h.app, USERNAME, PASSWORD);
    const page = (await me.post('/password', { current: 'nope-nope', password: MINE, confirm: MINE })).text;
    expect(page).toMatch(/<input id="current"[^>]* aria-invalid="true" aria-describedby="current-error">/);
    expect(page).toMatch(/<input id="password"[^>]* minlength="8"[^>]* aria-describedby="password-hint">/);
    expect(page).not.toContain('&#34;');
  });
});

describe('focus', () => {
  it('the cursor starts in the field with the error', async () => {
    const h = setup();
    const sam = await device(h.app, 'sam', TEMP);
    const page = (await sam.post('/password', { password: MINE, confirm: 'nope nope nope' })).text;
    expect(page.match(/ autofocus/g)).toHaveLength(1);
    expect(page).toMatch(/<input id="confirm"[^>]* autofocus/);
  });
});

describe('review fixes', () => {
  it("a stolen session's wrong guesses don't stop the owner changing it on their own phone", async () => {
    const h = setup();
    const thief = await device(h.app, USERNAME, PASSWORD);
    const owner = await device(h.app, USERNAME, PASSWORD);
    for (let i = 0; i < 6; i++) await thief.post('/password', { current: `guess-${i}-xx`, password: MINE, confirm: MINE });
    expect((await thief.post('/password', { current: PASSWORD, password: MINE, confirm: MINE })).status).toBe(429);
    expect((await owner.post('/password', { current: PASSWORD, password: MINE, confirm: MINE })).status).toBe(303);
    expect((await thief.get('/')).status).toBe(302); // and that signed the thief out
  });

  it('earlier wrong guesses never block choosing a password after a temporary reset', async () => {
    const h = setup();
    const me = await device(h.app, USERNAME, PASSWORD);
    for (let i = 0; i < 6; i++) await me.post('/password', { current: `guess-${i}-xx`, password: MINE, confirm: MINE });
    h.auth.setPasswordHash(h.userId, bcrypt.hashSync(TEMP, 4), { temporary: true });
    const again = await device(h.app, USERNAME, TEMP);
    expect(again.landing).toBe('/password');
    expect((await again.post('/password', { password: MINE, confirm: MINE })).status).toBe(303);
  });

  it('a reset on the server while the change is saving wins, and this device is signed out', async () => {
    const h = setup();
    const me = await device(h.app, USERNAME, PASSWORD);
    const adminTemp = bcrypt.hashSync('admin-reset-99', 4);
    // Hashing the new password (cost 12) takes far longer than this.
    setTimeout(() => h.auth.setPasswordHash(h.userId, adminTemp, { temporary: true }), 30);
    const res = await me.post('/password', { current: PASSWORD, password: MINE, confirm: MINE });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('/login');
    expect(h.auth.getUser(h.userId)).toMatchObject({ passwordHash: adminTemp, mustChangePassword: true });
    expect((await attempt(h.app, MINE)).res.status).toBe(401);
    expect(h.logs.some((l) => l.startsWith('password change dropped'))).toBe(true);
  });

  it('a removal on the server while the change is saving: no session for the old account', async () => {
    const h = setup();
    const sam = await device(h.app, 'sam', TEMP);
    setTimeout(() => h.auth.deleteUser(h.samId), 30);
    const res = await sam.post('/password', { password: MINE, confirm: MINE });
    expect(res.headers['location']).toBe('/login');
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE json_extract(data, '$.userId') = ?").get(h.samId)).toEqual({ n: 0 });
  });

  it('changeOwnPassword refuses when the password changed underneath', () => {
    const h = setup();
    const before = h.auth.getUser(h.samId)!.passwordHash;
    h.auth.setPasswordHash(h.samId, 'admin', { temporary: true });
    expect(h.auth.changeOwnPassword(h.samId, before, 'mine')).toBe(false);
    expect(h.auth.getUser(h.samId)).toMatchObject({ passwordHash: 'admin', mustChangePassword: true });
    expect(h.auth.changeOwnPassword(h.samId, 'admin', 'mine')).toBe(true);
    expect(h.auth.getUser(h.samId)).toMatchObject({ passwordHash: 'mine', mustChangePassword: false });
  });

  it('after a change, focus goes to the success message', async () => {
    const h = setup();
    const me = await device(h.app, USERNAME, PASSWORD);
    const res = await me.post('/password', { current: PASSWORD, password: MINE, confirm: MINE });
    const page = (await request(h.app).get('/password?done=1').set('Cookie', newCookie(res))).text;
    expect(page.match(/ autofocus/g)).toHaveLength(1);
    expect(page).toMatch(/<p class="msg msg-ok" role="status" tabindex="-1" autofocus>/);
  });
});
