import express, { type NextFunction, type Request, type Response } from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { currencySymbol, formatCents } from './money.js';
import { todayIn } from './months.js';
import { cookieNames, csrfProtection, requireLogin, requireOwnPassword, sessionMiddleware, signedInUser } from './auth.js';
import { prefsFor, type Config, type Prefs } from './config.js';
import type { Db } from './db/index.js';
import { createAuthRepo, createHouseholdRepo, createRepo, createStreakBoardRepo, type RequestScope, type ScopedUid } from './db/repo.js';
import { loginRouter } from './routes/login.js';
import { overviewRouter } from './routes/overview.js';
import { entriesRouter } from './routes/entries.js';
import { searchRouter } from './routes/search.js';
import { categoriesCssUrl, categoriesRouter } from './routes/categories.js';
import { budgetsRouter } from './routes/budgets.js';
import { exportRouter } from './routes/export.js';
import { moreRouter } from './routes/more.js';
import { passwordRouter } from './routes/password.js';
import { settingsRouter } from './routes/settings.js';
import { savingsLocals, savingsRouter } from './routes/savings.js';
import { debtsRouter } from './routes/debts.js';
import { sharedGoalsRouter } from './routes/shared.js';
import { recurringRouter } from './routes/recurring.js';
import { billsRouter } from './routes/bills.js';
import { importRouter } from './routes/import.js';
import { progressRouter } from './routes/progress.js';
import { yearRouter } from './routes/year.js';
import { runRecurring } from './recurring.js';
import { createNotifier, type Notifier } from './notifier.js';
import { pushRouter } from './routes/push.js';
import { makeRouteCtx, safeBack } from './routes/ctx.js';
import { loadAssets } from './assets.js';
import { compression } from './compress.js';

export interface AppDeps {
  config: Config;
  db: Db;
  log?: (msg: string) => void;
  /** Pause after a failed login. Default 300 ms; tests pass 0. */
  failDelayMs?: number;
  now?: () => number;
  /**
   * Push notifications (main.ts passes the running scheduler). Default: one that is never
   * started, so routes still work (key, subscribe, test).
   */
  notifier?: Notifier;
  /**
   * Why backups aren't healthy right now, or null (main.ts passes the backup job's status).
   * /healthz turns 503 when this returns something.
   */
  backupProblem?: () => string | null;
}

/** What a signed-in request runs inside: who it is, their currency and zone, the request's scope. */
type Signed = { id: number } & Prefs & RequestScope;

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
  const cookies = cookieNames(config);
  // Each signed-in request runs inside `signedIn.run({ id, …prefs }, …)`. The data repo reads
  // the account from there for every query and refuses to run without one, so a route can't
  // reach another person's data even by mistake. "Today" and money formatting read the
  // person's own time zone and currency from the same place.
  // The store also carries the request's scope (RequestScope in db/accounts.ts): a page view's
  // read memo (balances summed once per GET) and whether badges were already checked.
  const signedIn = new AsyncLocalStorage<Signed>();
  const current = (): Signed => {
    const store = signedIn.getStore();
    if (store === undefined) throw new Error('data access outside a signed-in request');
    return store;
  };
  const repoUid: ScopedUid = Object.assign(() => current().id, { scope: (): RequestScope | undefined => signedIn.getStore() });
  const repo = createRepo(db, repoUid);
  // Shared goals span people: a separate repo whose methods take the viewer's id explicitly and
  // return only totals, names and the viewer's own account.
  const household = createHouseholdRepo(db, config.CURRENCY);
  const notifier = deps.notifier ?? createNotifier({ db, config, log });

  // app.css, app.js, lib.js and htmx: hashed and precompressed once (re-read when edited in dev).
  const assets = loadAssets(rootDir, { watch: config.NODE_ENV === 'development' });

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
    // Views link the fingerprinted files through this ('/app.css' → '/app.css?v=<hash>').
    res.locals['asset'] = (path: string): string => assets.url(path);
    next();
  });
  // gzip / brotli for text responses (see compress.ts for why HTML is included).
  app.use(compression());
  // '/app.css?v=<current hash>' etc.: from memory, precompressed, cached for a year. No v or an
  // old v falls through to the handlers below with their usual caching.
  app.use((req, res, next) => assets.middleware(req, res, next));

  // The service worker must never be served stale from the HTTP cache (Chrome checks it for
  // updates; no-cache makes it revalidate every time).
  app.get('/sw.js', (_req, res, next) => {
    res.set({ 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' });
    res.type('text/javascript');
    res.sendFile(join(rootDir, 'public/sw.js'), { cacheControl: false }, (err) => {
      if (err) next(err);
    });
  });

  // The offline page sw.js caches at install. Static (no names, no amounts) and open to anyone,
  // with the same security headers as every page; no-cache so a new worker caches today's copy.
  app.get('/offline.html', (_req, res, next) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(join(rootDir, 'public/offline.html'), { cacheControl: false }, (err) => {
      if (err) next(err);
    });
  });

  app.use(express.static(join(rootDir, 'public'), { index: false, maxAge: 0 }));

  // htmx is served from node_modules (no CDN).
  app.get('/vendor/htmx.min.js', (_req, res, next) => {
    res.sendFile(join(rootDir, 'node_modules/htmx.org/dist/htmx.min.js'), { maxAge: '1d' }, (err) => {
      if (err) next(err);
    });
  });


  // Docker's HEALTHCHECK. Says only "ok" or what kind of problem there is, never any data.
  const healthCheck = db.prepare('SELECT 1 AS ok');
  app.get('/healthz', (_req, res) => {
    res.set('Cache-Control', 'no-store').type('text/plain');
    try {
      healthCheck.get();
    } catch (err) {
      log(`error: healthz: database check failed: ${err instanceof Error ? err.message : String(err)}`);
      res.status(503).send('database unavailable');
      return;
    }
    const problem = deps.backupProblem?.() ?? null;
    if (problem) {
      res.status(503).send(problem);
      return;
    }
    res.send('ok');
  });

  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  });

  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(sessionMiddleware(config, authRepo, deps.now ?? Date.now));
  // Import from bank posts a whole CSV file as text (and the preview a tick + category per
  // row): 3 MB for /import only, and only once someone is signed in. Everything else stays 10kb.
  const importBody = express.urlencoded({ extended: false, limit: '3mb', parameterLimit: 20_000 });
  app.use('/import', (req, res, next) => {
    if (req.method === 'POST' && req.session.userId !== undefined) importBody(req, res, next);
    else next();
  });
  app.use(express.urlencoded({ extended: false, limit: '10kb' }));
  app.use(csrfProtection({ secret: config.SESSION_SECRET, cookies, now: deps.now ?? Date.now }));

  app.use(loginRouter({ authRepo, log, failDelayMs: deps.failDelayMs ?? 300, cookies }));
  extra?.(app);


  app.use(requireLogin(authRepo));
  app.use(requireOwnPassword);
  app.use(passwordRouter({ authRepo, log, failDelayMs: deps.failDelayMs ?? 300, cookies }));
  app.use((req, res, next) => {
    res.locals.signedIn = true;
    const user = signedInUser(res);
    const prefs = prefsFor(user, config);
    res.locals.money = (cents: number): string => formatCents(cents, prefs.currency);
    // a shared goal's amounts are in its members' currency (never converted)
    res.locals.moneyIn = (cents: number, currency: string | null): string => formatCents(cents, currency ?? prefs.currency);
    res.locals.symbol = currencySymbol(prefs.currency);
    res.locals['currency'] = prefs.currency; // <body data-currency>: lib.js amountCents follows the same rule
    // app.js compares these with the phone's clock when the app comes back from the background.
    res.locals.clientToday = todayIn(prefs.timeZone, new Date((deps.now ?? Date.now)()));
    res.locals.clientZone = prefs.timeZone;
    // This page's own address: where the Add sheet comes back to, and what a page reloads
    // when an entry changes under it.
    res.locals.here = safeBack(req.originalUrl) ?? '/';
    // The head's /categories.css link, versioned by this person's colours (read at render time,
    // inside the signed-in context below).
    res.locals['categoriesCss'] = (): string => categoriesCssUrl(repo);
    signedIn.run({ id: user.id, ...prefs, reads: null, badgesChecked: false }, next);
  });
  const ctx = makeRouteCtx(config, repo, deps.now ?? Date.now, current);
  // Repeating entries that came due are posted before any page reads the data (one indexed
  // query when nothing is due). Never throws; skipped ones are logged.
  app.use((req, _res, next) => {
    runRecurring(repo, ctx.today(), log, `user ${current().id}`);
    // From here on a page view remembers what it has read (listAccounts); a write never does.
    if (req.method === 'GET' || req.method === 'HEAD') current().reads = new Map();
    next();
  });
  // After a save has answered:
  // - a saved, edited or restored entry can push a budget past 80 % / 100 %: check that person's
  //   alerts right away instead of waiting for the next tick (still sent at most once);
  // - any write can earn a badge (an entry, a check-in, a deposit or goal, a payment, an import,
  //   a budget…): bring that person's badges up to date, unless the page it answered with already
  //   did (celebrations on a write). Page views never check badges, they only show what's pending;
  //   the notifier tick catches the ones a date earns.
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const store = current();
    const entrySaved = req.method === 'POST' && (/^\/entries(\/|$)/.test(req.path) || /^\/import\/\d+\/confirm$/.test(req.path));
    const badges = !/^\/push(\/|$)/.test(req.path);
    if (entrySaved || badges) {
      res.on('finish', () => {
        if (res.statusCode >= 400) return;
        if (entrySaved) notifier.entrySaved(store.id);
        if (badges && !store.badgesChecked) {
          store.badgesChecked = true;
          try {
            createRepo(db, store.id).checkBadges(todayIn(store.timeZone, new Date((deps.now ?? Date.now)())));
          } catch (err) {
            log(`error: badges for user ${store.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      });
    }
    next();
  });
  app.use(pushRouter(ctx, notifier, log));
  app.use(overviewRouter(ctx));
  app.use(searchRouter(ctx)); // before /entries/:id
  app.use(entriesRouter(ctx));
  app.use(budgetsRouter(ctx));
  app.use(sharedGoalsRouter(ctx, household));
  app.use(debtsRouter(ctx, () => savingsLocals(ctx, household))); // /savings/debts/…
  app.use(savingsRouter(ctx, household));
  app.use(recurringRouter(ctx));
  app.use(billsRouter(ctx));
  app.use(importRouter(ctx));
  app.use(progressRouter(ctx, createStreakBoardRepo(db)));
  app.use(yearRouter(ctx));
  app.use(exportRouter(ctx));
  app.use(categoriesRouter(ctx));
  app.use(moreRouter());
  app.use(settingsRouter({ authRepo, repo, config, log, household }));

  app.use((_req, res) => {
    res.status(404).render('error', {
      title: 'Not found',
      message: "We couldn't find that page.",
      csrf: res.locals.csrf ?? '',
      signedIn: Boolean(res.locals.user),
    });
  });

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    // Client mistakes flagged by body parsing (too large, bad charset, malformed): 4xx, not a crash.
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const importing = status === 413 && /^\/import(\/|$)/.test(req.path);
      res.status(status).render('error', {
        title: importing ? 'File too big' : status === 413 ? 'Too much text' : 'Something is off',
        message: importing
          ? 'That file is too big to import in one go (2 MB at most). Export a shorter date range from your bank and try again.'
          : status === 413
          ? 'That was more text than the app accepts. Shorten it and try again.'
          : "That didn't look right. Go back, reload the page, and try again.",
        csrf: '',
        ...(importing ? { back: '/import' } : {}),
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
