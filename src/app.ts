import express, { type NextFunction, type Request, type Response } from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { currencySymbol, formatCents } from './money.js';
import { csrfProtection, requireLogin, requireOwnPassword, sessionMiddleware } from './auth.js';
import type { Config } from './config.js';
import type { Db } from './db/index.js';
import { createAuthRepo, createRepo } from './db/repo.js';
import { loginRouter } from './routes/login.js';
import { overviewRouter } from './routes/overview.js';
import { entriesRouter } from './routes/entries.js';
import { categoriesRouter } from './routes/categories.js';
import { budgetsRouter } from './routes/budgets.js';
import { exportRouter } from './routes/export.js';
import { moreRouter } from './routes/more.js';
import { passwordRouter } from './routes/password.js';
import { settingsRouter } from './routes/settings.js';
import { savingsRouter } from './routes/savings.js';
import { makeRouteCtx, type Prefs } from './routes/ctx.js';

export interface AppDeps {
  config: Config;
  db: Db;
  log?: (msg: string) => void;
  /** Pause after a failed login. Default 300 ms; tests pass 0. */
  failDelayMs?: number;
  now?: () => number;
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ');

export function createApp(
  deps: AppDeps,
  /** Test hook: mount extra routes before the login wall. */
  extra?: (app: express.Express) => void,
): express.Express {
  const { config, db } = deps;
  const log = deps.log ?? ((m: string) => console.log(m));
  // views/, public/ and node_modules/ are found from the working directory (the app root).
  const rootDir = process.cwd();
  const authRepo = createAuthRepo(db);
  // Each signed-in request runs inside `signedIn.run({ id, …prefs }, …)`. The data repo reads
  // the account from there for every query and refuses to run without one, so a route can't
  // reach another person's data even by mistake. "Today" and money formatting read the
  // person's own time zone and currency from the same place.
  const signedIn = new AsyncLocalStorage<{ id: number } & Prefs>();
  const current = (): { id: number } & Prefs => {
    const store = signedIn.getStore();
    if (store === undefined) throw new Error('data access outside a signed-in request');
    return store;
  };
  const repo = createRepo(db, () => current().id);

  const app = express();
  app.disable('x-powered-by');
  // Exactly one proxy hop (Tailscale Funnel → loopback publish). Safe only while the
  // container port is published on 127.0.0.1 only.
  app.set('trust proxy', 1);
  app.set('view engine', 'ejs');
  app.set('views', join(rootDir, 'views'));

  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
      // The Funnel address is public: keep it out of search results.
      'X-Robots-Tag': 'noindex, nofollow',
    });
    if (config.NODE_ENV === 'production') {
      res.set('Strict-Transport-Security', 'max-age=31536000');
    }
    next();
  });

  app.use(express.static(join(rootDir, 'public'), { index: false, maxAge: 0 }));

  // htmx is served from node_modules (no CDN).
  app.get('/vendor/htmx.min.js', (_req, res, next) => {
    res.sendFile(join(rootDir, 'node_modules/htmx.org/dist/htmx.min.js'), { maxAge: '1d' }, (err) => {
      if (err) next(err);
    });
  });


  app.get('/healthz', (_req, res) => {
    res.set('Cache-Control', 'no-store').type('text/plain').send('ok');
  });

  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  });

  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(sessionMiddleware(config, authRepo, deps.now ?? Date.now));
  app.use(express.urlencoded({ extended: false, limit: '10kb' }));
  app.use(csrfProtection);

  app.use(loginRouter({ authRepo, log, failDelayMs: deps.failDelayMs ?? 300 }));
  extra?.(app);


  app.use(requireLogin(authRepo));
  app.use(requireOwnPassword);
  app.use(passwordRouter({ authRepo, log, failDelayMs: deps.failDelayMs ?? 300 }));
  app.use((_req, res, next) => {
    res.locals['signedIn'] = true;
    const user = res.locals['user'] as { id: number; currency: string | null; timeZone: string | null };
    const prefs: Prefs = { currency: user.currency ?? config.CURRENCY, timeZone: user.timeZone ?? config.TZ };
    res.locals['money'] = (cents: number): string => formatCents(cents, prefs.currency);
    res.locals['symbol'] = currencySymbol(prefs.currency);
    signedIn.run({ id: user.id, ...prefs }, next);
  });
  const ctx = makeRouteCtx(config, repo, deps.now ?? Date.now, current);
  app.use(overviewRouter(ctx));
  app.use(entriesRouter(ctx));
  app.use(budgetsRouter(ctx));
  app.use(savingsRouter(ctx));
  app.use(exportRouter(ctx));
  app.use(categoriesRouter(ctx));
  app.use(moreRouter());
  app.use(settingsRouter({ authRepo, config, log }));

  app.use((_req, res) => {
    res.status(404).render('error', {
      title: 'Not found',
      message: "We couldn't find that page.",
      csrf: res.locals['csrf'] ?? '',
      signedIn: Boolean(res.locals['user']),
    });
  });

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    // Client mistakes flagged by body parsing (too large, bad charset, malformed): 4xx, not a crash.
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).render('error', {
        title: status === 413 ? 'Too much text' : 'Something is off',
        message: status === 413
          ? 'That was more text than the app accepts. Shorten it and try again.'
          : "That didn't look right. Go back, reload the page, and try again.",
        csrf: '',
      });
      return;
    }
    log(`error: ${req.method} ${req.path}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    res.status(500).render('error', {
      title: 'Something went wrong',
      message: 'Something went wrong on our side. Try again in a moment.',
      csrf: '',
    });
  });

  return app;
}
