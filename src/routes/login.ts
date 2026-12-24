import { Router, type Request, type Response } from 'express';
import type { AuthRepo } from '../db/repo.js';
import {
  CHOOSE_PASSWORD_PATH,
  clearSessionCookie,
  type CookieNames,
  USERNAME_RE,
  loginLimiters,
  newCsrfToken,
  normalizeUsername,
  TOO_MANY_MESSAGE,
  verifyLogin,
  WRONG_PASSWORD_MESSAGE,
} from '../auth.js';

interface Deps {
  authRepo: AuthRepo;
  log: (msg: string) => void;
  failDelayMs: number;
  cookies: CookieNames;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function loginRouter({ authRepo, log, failDelayMs, cookies }: Deps): Router {
  const router = Router();

  /**
   * What the log shows for a failed sign-in: the name only if it is a real account. Anything
   * else (a typo, a bot's guess, or a password typed into the name box) is logged as `?`.
   */
  const logName = (name: string): string =>
    USERNAME_RE.test(name) && authRepo.getUserByUsername(name) ? name : '?';

  const renderLogin = (req: Request, res: Response, status: number, error?: string): void => {
    res.status(status).render('login', {
      title: 'Sign in',
      error: error ?? '',
      username: normalizeUsername((req.body as Record<string, unknown> | undefined)?.['username']).slice(0, 32),
      csrf: res.locals.csrf ?? '',
    });
  };

  router.get('/login', (req, res) => {
    if (req.session.userId !== undefined) return res.redirect(302, '/');
    renderLogin(req, res, 200);
  });

  router.post(
    '/login',
    ...loginLimiters((req, res) => {
      log(`login blocked (rate limit) ip=${req.ip}`);
      renderLogin(req, res, 429, TOO_MANY_MESSAGE);
    }),
    async (req, res, next) => {
      try {
        const body = req.body as Record<string, unknown>;
        const name = normalizeUsername(body['username']);
        const user = await verifyLogin(authRepo, name, body['password']);
        if (!user) {
          log(`login failed user=${logName(name)} ip=${req.ip}`);
          await sleep(failDelayMs);
          return renderLogin(req, res, 401, WRONG_PASSWORD_MESSAGE);
        }
        req.session.regenerate((err) => {
          if (err) return next(err);
          req.session.userId = user.id;
          req.session.csrf = newCsrfToken();
          req.session.save((saveErr) => {
            if (saveErr) return next(saveErr);
            res.clearCookie(cookies.login, { path: '/', httpOnly: true, sameSite: 'strict', secure: cookies.secure });
            log(`login ok user=${user.username} ip=${req.ip}`);
            res.redirect(302, user.mustChangePassword ? CHOOSE_PASSWORD_PATH : '/');
          });
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post('/logout', (req, res, next) => {
    // This phone stops getting the person's notifications (app.js also unsubscribes the browser).
    const { userId, pushEndpoint } = req.session;
    if (userId !== undefined && pushEndpoint) authRepo.removePushSubscription(userId, pushEndpoint);
    req.session.destroy((err) => {
      if (err) return next(err);
      clearSessionCookie(res, cookies);
      res.redirect(302, '/login');
    });
  });

  return router;
}
