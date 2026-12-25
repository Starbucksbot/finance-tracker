import bcrypt from 'bcryptjs';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import session from 'express-session';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { Config } from './config.js';
import type { AuthRepo, User } from './db/repo.js';

/** The signed-in account as routes and views see it (`res.locals.user`, set by requireLogin). */
export interface SignedInUser {
  id: number;
  username: string;
  displayName: string;
  mustChangePassword: boolean;
  /** Their own currency and time zone; null = the server's default (see prefsFor). */
  currency: string | null;
  timeZone: string | null;
}

declare global {
  // Express's own extension point for typing res.locals.
  namespace Express {
    /** What the app puts in `res.locals` (views read it too). */
    interface Locals {
      /** Set by requireLogin. */
      user?: SignedInUser;
      /** This page's CSRF token (csrfProtection). */
      csrf?: string;
      /** Past the login wall. */
      signedIn?: boolean;
      /** /password: the current password was wrong (counts toward its rate limit). */
      wrongCurrent?: boolean;
      // Set for every signed-in page (app.ts), in the person's own currency and time zone:
      /** "$1,234.50". */
      money?: (cents: number) => string;
      /** An amount in another currency (a shared goal's members'); null = the person's own. */
      moneyIn?: (cents: number, currency: string | null) => string;
      /** "$", "€"… */
      symbol?: string;
      /** Today ('YYYY-MM-DD') and the zone, for app.js to notice a new day after resume. */
      clientToday?: string;
      clientZone?: string;
      /** This page's own address (where sheets come back to). */
      here?: string;
    }
  }
}

/** The signed-in account (only behind requireLogin; throws anywhere else). */
export function signedInUser(res: Response): SignedInUser {
  const user = res.locals.user;
  if (!user) throw new Error('no one is signed in');
  return user;
}

declare module 'express-session' {
  interface SessionData {
    /** The signed-in account. */
    userId?: number;
    csrf?: string;
    /** This browser's push endpoint, once it subscribed in this session (removed on sign-out). */
    pushEndpoint?: string;
  }
}

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 200;
/**
 * The login page's CSRF token is good for this long. It lives in a signed cookie, not in a
 * session: the login page is on the public internet, and opening it must not write anything
 * to the database (bots could otherwise fill the sessions table).
 */
const LOGIN_TOKEN_MS = 2 * 60 * 60 * 1000;
export const TOO_MANY_MESSAGE = 'Too many attempts. Try again later.';
export const WRONG_PASSWORD_MESSAGE = "That name or password isn't right. Try again.";

/** Lowercase letters, digits, dot, dash, underscore; 2–32 characters. */
export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
export const normalizeUsername = (v: unknown): string =>
  typeof v === 'string' ? v.normalize('NFKC').trim().toLowerCase() : '';

// ---------- password ----------

export async function verifyPassword(plain: unknown, hash: string): Promise<boolean> {
  if (typeof plain !== 'string' || plain.length === 0 || plain.length > MAX_PASSWORD_LENGTH) {
    return false;
  }
  return bcrypt.compare(plain, hash);
}

const BCRYPT_COST = 12;
export const hashPassword = (plain: string): Promise<string> => bcrypt.hash(plain, BCRYPT_COST);

// Compared against when the name doesn't exist, so a wrong name takes as long as a wrong
// password and the login page doesn't reveal which names are real.
let dummyHash: Promise<string> | undefined;

/** The account for this name and password, or undefined. Same timing either way. */
export async function verifyLogin(repo: AuthRepo, username: unknown, password: unknown): Promise<User | undefined> {
  const name = normalizeUsername(username);
  const user = USERNAME_RE.test(name) ? repo.getUserByUsername(name) : undefined;
  dummyHash ??= bcrypt.hash('not-a-real-password', BCRYPT_COST);
  const ok = await verifyPassword(password, user?.passwordHash ?? (await dummyHash));
  return ok ? user : undefined;
}

// ---------- session store (SQLite, via repo) ----------

/** How far the stored session expiry may lag the cookie's before a touch writes it. */
export const TOUCH_SLACK_MS = 24 * 60 * 60 * 1000;

class SqliteSessionStore extends session.Store {
  private timer: NodeJS.Timeout;

  constructor(
    private repo: AuthRepo,
    private ttlMs: number,
    private now: () => number = Date.now,
  ) {
    super();
    this.repo.pruneSessions(this.now());
    this.timer = setInterval(() => this.repo.pruneSessions(this.now()), 60 * 60 * 1000);
    this.timer.unref();
  }

  /** Every save or touch (each request, sessions are rolling) pushes the expiry out again. */
  private expiry(sess: session.SessionData): number {
    return this.now() + (sess.cookie?.originalMaxAge ?? this.ttlMs);
  }

  override get(sid: string, cb: (err: unknown, sess?: session.SessionData | null) => void): void {
    try {
      const raw = this.repo.getSession(sid, this.now());
      cb(null, raw ? (JSON.parse(raw) as session.SessionData) : null);
    } catch (err) {
      cb(err);
    }
  }

  override set(sid: string, sess: session.SessionData, cb?: (err?: unknown) => void): void {
    try {
      this.repo.setSession(sid, JSON.stringify(sess), this.expiry(sess));
      cb?.();
    } catch (err) {
      cb?.(err);
    }
  }

  /**
   * Rolling sessions touch on every request. The stored expiry is only written when it moves by
   * more than a day, so page views are pure reads; the cookie still rolls every time, and the
   * stored one is never more than a day short of it (30 days unused can end up to a day sooner).
   */
  override touch(sid: string, sess: session.SessionData, cb?: (err?: unknown) => void): void {
    try {
      this.repo.touchSession(sid, this.expiry(sess), TOUCH_SLACK_MS);
      cb?.();
    } catch (err) {
      cb?.(err);
    }
  }

  override destroy(sid: string, cb?: (err?: unknown) => void): void {
    try {
      this.repo.destroySession(sid);
      cb?.();
    } catch (err) {
      cb?.(err);
    }
  }
}

/**
 * The cookie names. Browsers don't keep cookies apart by port, so the phone also sends this
 * app's cookies to the other services on the same Funnel hostname (:443, :8443), and those could
 * set a cookie of the same name. The names are specific to this app, and in production they carry
 * the `__Host-` prefix: the browser then only accepts them with Secure, Path=/ and no Domain,
 * so nothing can set them for a parent domain.
 */
export interface CookieNames {
  session: string;
  login: string;
  secure: boolean;
}

export function cookieNames(config: Pick<Config, 'NODE_ENV'>): CookieNames {
  const production = config.NODE_ENV === 'production';
  const prefix = production ? '__Host-' : '';
  return { session: `${prefix}finance-tracker.sid`, login: `${prefix}finance-tracker.login`, secure: production };
}

/** Removes the session cookie (sign-out); the attributes must match the ones it was set with. */
export function clearSessionCookie(res: Response, names: CookieNames): void {
  res.clearCookie(names.session, { path: '/', httpOnly: true, sameSite: 'strict', secure: names.secure });
}

export function sessionMiddleware(config: Config, repo: AuthRepo, now: () => number): RequestHandler {
  const ttlMs = config.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
  return session({
    name: cookieNames(config).session,
    secret: config.SESSION_SECRET,
    resave: false,
    // Nobody gets a session until they sign in (the login page's token is a signed cookie).
    saveUninitialized: false,
    // Every response renews the cookie and the stored expiry: 30 days means 30 days unused.
    rolling: true,
    store: new SqliteSessionStore(repo, ttlMs, now),
    cookie: {
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
      secure: config.NODE_ENV === 'production' ? true : 'auto',
      maxAge: ttlMs,
    },
  });
}

// ---------- login limiters ----------

/** Limits on failed sign-ins (successful ones never count). */
export const LOGIN_LIMITS = {
  /** Per client IP: 5 per 15 minutes. */
  perIp: { limit: 5, windowMs: 15 * 60 * 1000 },
  /** Per sign-in name (any case): 10 per hour. Only that name is held up. */
  perName: { limit: 10, windowMs: 60 * 60 * 1000 },
  /** Everyone together: a backstop against a large attack from many addresses. */
  global: { limit: 200, windowMs: 60 * 60 * 1000 },
} as const;

/**
 * The key for the per-name limit. Names that don't exist count the same as real ones, so the
 * limit doesn't reveal which names are real. Hashed, so whatever was typed into the name box
 * (sometimes a password) isn't kept in memory as typed.
 */
export const nameLimitKey = (v: unknown): string =>
  `name:${createHash('sha256').update(normalizeUsername(v)).digest('hex').slice(0, 32)}`;

/** `onLimited` renders the 429 page. */
export function loginLimiters(onLimited: RequestHandler): RequestHandler[] {
  const common = {
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    handler: onLimited,
  } as const;
  return [
    rateLimit({ ...common, ...LOGIN_LIMITS.perIp, keyGenerator: (req) => ipKeyGenerator(req.ip ?? 'unknown') }),
    rateLimit({
      ...common,
      ...LOGIN_LIMITS.perName,
      keyGenerator: (req) => nameLimitKey((req.body as Record<string, unknown> | undefined)?.['username']),
    }),
    rateLimit({ ...common, ...LOGIN_LIMITS.global, keyGenerator: () => 'all' }),
  ];
}

// ---------- login required ----------

/** Lets signed-in people through and puts their account in `res.locals.user`. */
export function requireLogin(repo: AuthRepo): RequestHandler {
  return (req, res, next) => {
    const user = req.session.userId === undefined ? undefined : repo.getUser(req.session.userId);
    if (user) {
      res.locals.user = {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        mustChangePassword: user.mustChangePassword,
        currency: user.currency,
        timeZone: user.timeZone,
      };
      return next();
    }
    if (req.session.userId !== undefined) delete req.session.userId; // account was removed
    sendToLogin(req, res);
  };
}

export const CHOOSE_PASSWORD_PATH = '/password';

/**
 * Someone who signed in with a temporary password can only reach the page where they choose
 * their own (and sign out, which is mounted before this).
 */
export const requireOwnPassword: RequestHandler = (req, res, next) => {
  const user = res.locals.user;
  if (!user?.mustChangePassword || req.path === CHOOSE_PASSWORD_PATH) return next();
  if (req.get('HX-Request')) {
    res.set('HX-Redirect', CHOOSE_PASSWORD_PATH).status(403).type('text/plain').send('Choose a password first');
    return;
  }
  res.redirect(302, CHOOSE_PASSWORD_PATH);
};

function sendToLogin(req: Request, res: Response): void {
  if (req.get('HX-Request')) {
    res.set('HX-Redirect', '/login').status(401).type('text/plain').send('Sign in required');
    return;
  }
  res.redirect(302, '/login');
}

// ---------- CSRF ----------

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function newCsrfToken(): string {
  return randomBytes(32).toString('hex');
}

function tokensMatch(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// The login page's token: nonce (32 hex) + expiry in ms (12 hex) + HMAC (64 hex), all hex so it
// fits a form field. The same value goes in a cookie and in the form (double submit); the HMAC
// means only this server can have made it, and the expiry means it can't be kept for ever.
const loginKey = (secret: string): Buffer => createHmac('sha256', secret).update('finance-tracker login csrf').digest();
const loginMac = (secret: string, body: string): string =>
  createHmac('sha256', loginKey(secret)).update(body).digest('hex');

export function newLoginToken(secret: string, nowMs: number): string {
  const body = randomBytes(16).toString('hex') + (nowMs + LOGIN_TOKEN_MS).toString(16).padStart(12, '0');
  return body + loginMac(secret, body);
}

export function loginTokenValid(secret: string, token: unknown, nowMs: number): boolean {
  if (typeof token !== 'string' || !/^[0-9a-f]{108}$/.test(token)) return false;
  const body = token.slice(0, 44);
  if (!tokensMatch(token.slice(44), loginMac(secret, body))) return false;
  return parseInt(body.slice(32), 16) > nowMs;
}

/** One cookie's value from the request (no cookie-parser dependency). */
export function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export interface CsrfOptions {
  secret: string;
  cookies: CookieNames;
  now: () => number;
}

const pageExpired = (res: Response): void => {
  res.status(403).render('error', {
    title: 'Page expired',
    message: 'This page expired. Go back, reload it, and try again.',
    csrf: '',
    reload: true, // app.js offers a Reload button instead of failing silently
  });
};

/**
 * Signed-in people: a random token kept in their session, sent back as `_csrf` form field or
 * `X-CSRF-Token` header on every unsafe request. The login page (nobody signed in yet): a signed,
 * short-lived token in a cookie and the form, so opening it stores nothing on the server.
 */
export function csrfProtection({ secret, cookies, now }: CsrfOptions): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const isLogin = req.path === '/login';
    if (SAFE_METHODS.has(req.method)) {
      if (req.session.userId !== undefined) {
        req.session.csrf ??= newCsrfToken();
        res.locals.csrf = req.session.csrf;
      } else if (isLogin) {
        const token = newLoginToken(secret, now());
        res.cookie(cookies.login, token, {
          path: '/',
          httpOnly: true,
          sameSite: 'strict',
          secure: cookies.secure,
          maxAge: LOGIN_TOKEN_MS,
        });
        res.locals.csrf = token;
      } else {
        res.locals.csrf = '';
      }
      return next();
    }
    const sent = (req.body as Record<string, unknown> | undefined)?.['_csrf'] ?? req.get('x-csrf-token');
    if (isLogin) {
      const cookie = readCookie(req, cookies.login);
      if (typeof sent !== 'string' || !cookie || !tokensMatch(sent, cookie) || !loginTokenValid(secret, sent, now())) {
        return pageExpired(res);
      }
      res.locals.csrf = sent;
      return next();
    }
    const expected = req.session.csrf;
    if (typeof sent !== 'string' || !expected || !tokensMatch(sent, expected)) return pageExpired(res);
    res.locals.csrf = expected;
    next();
  };
}
