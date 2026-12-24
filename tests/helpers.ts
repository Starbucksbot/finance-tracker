import request from 'supertest';
import type express from 'express';
import { createApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { openDb, type Db } from '../src/db/index.js';
import { createAuthRepo } from '../src/db/repo.js';
import bcrypt from 'bcryptjs';

export const USERNAME = 'me';
export const PASSWORD = 'correct horse battery';
const HASH = bcrypt.hashSync(PASSWORD, 4);

/** Add an account (cheap hash for speed). Returns its id. */
export function addUser(db: Db, username: string, password = PASSWORD, displayName = username): number {
  const r = createAuthRepo(db).createUser({ username, displayName, passwordHash: username === USERNAME && password === PASSWORD ? HASH : bcrypt.hashSync(password, 4) });
  if (!r.ok) throw new Error('duplicate user');
  return r.id;
}

function testConfig(over: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    SESSION_SECRET: 's'.repeat(40),
    ...over,
  });
}

export function makeApp(
  over: Record<string, string> = {},
  extra?: (app: express.Express) => void,
  now?: () => number,
) {
  const db = openDb(':memory:');
  const userId = addUser(db, USERNAME);
  const logs: string[] = [];
  const app = createApp(
    { config: testConfig(over), db, log: (m) => logs.push(m), failDelayMs: 0, ...(now ? { now } : {}) },
    extra,
  );
  return { app, db, logs, userId };
}

export function csrfFrom(html: string): string {
  const m = /name="_csrf" value="([0-9a-f]+)"/.exec(html);
  if (!m) throw new Error('no csrf token in page');
  return m[1] as string;
}

const setCookie = (res: request.Response, re: RegExp): string | undefined =>
  (res.headers['set-cookie'] as unknown as string[] | undefined)?.find((c) => re.test(c));

/** The session cookie (`finance-tracker.sid`, `__Host-` prefixed in production). */
export const cookieOf = (res: request.Response): string | undefined =>
  setCookie(res, /^(__Host-)?finance-tracker\.sid=/);

/** The login page's signed CSRF cookie. */
export const loginCookieOf = (res: request.Response): string | undefined =>
  setCookie(res, /^(__Host-)?finance-tracker\.login=/);

/** GET /login → token + its cookie (no session is made), optionally from a given client IP. */
export async function loginPage(app: express.Express, ip?: string) {
  const req = request(app).get('/login');
  if (ip) req.set('X-Forwarded-For', ip);
  const res = await req;
  return { res, token: csrfFrom(res.text), cookie: (loginCookieOf(res) ?? '').split(';')[0] as string };
}

export async function attempt(app: express.Express, password: string, ip?: string, username = USERNAME) {
  const { token, cookie } = await loginPage(app, ip);
  const req = request(app).post('/login').set('Cookie', cookie).type('form').send({ _csrf: token, username, password });
  if (ip) req.set('X-Forwarded-For', ip);
  return { res: await req, cookie };
}

/** Sign in and return helpers for authenticated requests. */
export async function signIn(over: Record<string, string> = {}) {
  const ctx = makeApp(over);
  return signInAs(ctx, USERNAME, PASSWORD);
}

/** Sign an existing account in on an existing app. */
export async function signInAs<C extends { app: express.Express }>(ctx: C, username: string, password: string) {
  const { res } = await attempt(ctx.app, password, undefined, username);
  if (res.status !== 302) throw new Error(`sign-in failed for ${username}: ${res.status}`);
  const cookie = (cookieOf(res) ?? '').split(';')[0] as string;
  const token = csrfFrom((await request(ctx.app).get('/more').set('Cookie', cookie)).text);
  const get = (url: string, htmx = false) => {
    const r = request(ctx.app).get(url).set('Cookie', cookie);
    return htmx ? r.set('HX-Request', 'true') : r;
  };
  const post = (url: string, body: Record<string, string>, htmx = false) => {
    const r = request(ctx.app).post(url).set('Cookie', cookie).type('form').send({ _csrf: token, ...body });
    return htmx ? r.set('HX-Request', 'true') : r;
  };
  return { ...ctx, get, post, cookie, token };
}
