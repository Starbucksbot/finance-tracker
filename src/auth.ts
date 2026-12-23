import bcrypt from 'bcryptjs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import session from 'express-session';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { Config } from './config.js';
import type { AuthRepo, User } from './db/repo.js';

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
 * A session made just by opening the login page (to hold its CSRF token) lives this long.
 * The login page is on the public internet, so bots must not be able to fill the sessions
 * table with month-long rows. Signing in regenerates the session with the full lifetime.
 */
const LOGIN_PAGE_SESSION_MS = 2 * 60 * 60 * 1000;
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

  private expiry(sess: session.SessionData): number {
    const e = sess.cookie?.expires;
    return e ? new Date(e).getTime() : this.now() + this.ttlMs;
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

  override touch(sid: string, sess: session.SessionData, cb?: (err?: unknown) => void): void {
    try {
      this.repo.touchSession(sid, this.expiry(sess));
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

export function sessionMiddleware(config: Config, repo: AuthRepo, now: () => number): RequestHandler {
  const ttlMs = config.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
  return session({
    name: 'fin.sid',
    secret: config.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    store: new SqliteSessionStore(repo, ttlMs, now),
    cookie: {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.NODE_ENV === 'production' ? true : 'auto',
      maxAge: ttlMs,
    },
  });
}

// ---------- login limiters ----------

/**
 * Only failed attempts count. Per client IP: 5 / 15 min. Everyone together: 20 / hour.
 * `onLimited` renders the 429 page.
 */
export function loginLimiters(onLimited: RequestHandler): RequestHandler[] {
  const common = {
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    handler: onLimited,
  } as const;
  return [
    rateLimit({
      ...common,
      windowMs: 15 * 60 * 1000,
      limit: 5,
      keyGenerator: (req) => ipKeyGenerator(req.ip ?? 'unknown'),
    }),
    rateLimit({ ...common, windowMs: 60 * 60 * 1000, limit: 20, keyGenerator: () => 'all' }),
  ];
}

// ---------- login required ----------

/** Lets signed-in people through and puts their account in `res.locals.user`. */
export function requireLogin(repo: AuthRepo): RequestHandler {
  return (req, res, next) => {
    const user = req.session.userId === undefined ? undefined : repo.getUser(req.session.userId);
    if (user) {
      res.locals['user'] = {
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
  const user = res.locals['user'] as { mustChangePassword?: boolean } | undefined;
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

/**
 * Safe requests: make sure the session has a token (only for the login page and signed-in
 * users, so bots hitting other URLs don't create sessions). Unsafe requests: the token must
 * arrive as `_csrf` form field or `X-CSRF-Token` header.
 */
export const csrfProtection: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  if (SAFE_METHODS.has(req.method)) {
    if (req.session.userId !== undefined) {
      req.session.csrf ??= newCsrfToken();
    } else if (req.path === '/login') {
      req.session.csrf ??= newCsrfToken();
      req.session.cookie.maxAge = LOGIN_PAGE_SESSION_MS;
    }
    res.locals['csrf'] = req.session.csrf ?? '';
    return next();
  }
  const sent = (req.body as Record<string, unknown> | undefined)?.['_csrf'] ?? req.get('x-csrf-token');
  const expected = req.session.csrf;
  if (typeof sent !== 'string' || !expected || !tokensMatch(sent, expected)) {
    res.status(403).render('error', {
      title: 'Page expired',
      message: 'This page expired. Go back, reload it, and try again.',
      csrf: '',
    });
    return;
  }
  res.locals['csrf'] = expected;
  next();
};
