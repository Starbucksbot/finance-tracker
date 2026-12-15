import bcrypt from 'bcryptjs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import session from 'express-session';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { Config } from './config.js';
import type { Repo } from './db/repo.js';

declare module 'express-session' {
  interface SessionData {
    authed?: boolean;
    csrf?: string;
  }
}

export const MAX_PASSWORD_LENGTH = 200;
/**
 * A session made just by opening the login page (to hold its CSRF token) lives this long.
 * The login page is on the public internet, so bots must not be able to fill the sessions
 * table with month-long rows. Signing in regenerates the session with the full lifetime.
 */
export const LOGIN_PAGE_SESSION_MS = 2 * 60 * 60 * 1000;
export const TOO_MANY_MESSAGE = 'Too many attempts. Try again later.';
export const WRONG_PASSWORD_MESSAGE = "That password isn't right. Try again.";

// ---------- password ----------

export async function verifyPassword(plain: unknown, hash: string): Promise<boolean> {
  if (typeof plain !== 'string' || plain.length === 0 || plain.length > MAX_PASSWORD_LENGTH) {
    return false;
  }
  return bcrypt.compare(plain, hash);
}

// ---------- session store (SQLite, via repo) ----------

export class SqliteSessionStore extends session.Store {
  private timer: NodeJS.Timeout;

  constructor(
    private repo: Repo,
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

export function sessionMiddleware(config: Config, repo: Repo, now: () => number): RequestHandler {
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

export const requireLogin: RequestHandler = (req, res, next) => {
  if (req.session.authed) return next();
  if (req.get('HX-Request')) {
    res.set('HX-Redirect', '/login').status(401).type('text/plain').send('Sign in required');
    return;
  }
  res.redirect(302, '/login');
};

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
    if (req.session.authed) {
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
