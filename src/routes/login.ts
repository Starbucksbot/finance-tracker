import { Router, type Request, type Response } from 'express';
import type { Config } from '../config.js';
import {
  loginLimiters,
  newCsrfToken,
  TOO_MANY_MESSAGE,
  verifyPassword,
  WRONG_PASSWORD_MESSAGE,
} from '../auth.js';

interface Deps {
  config: Config;
  log: (msg: string) => void;
  failDelayMs: number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function loginRouter({ config, log, failDelayMs }: Deps): Router {
  const router = Router();

  const renderLogin = (req: Request, res: Response, status: number, error?: string): void => {
    res.status(status).render('login', {
      title: 'Sign in',
      error: error ?? '',
      csrf: req.session.csrf ?? '',
    });
  };

  router.get('/login', (req, res) => {
    if (req.session.authed) return res.redirect(302, '/');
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
        const password = (req.body as Record<string, unknown>)['password'];
        const ok = await verifyPassword(password, config.APP_PASSWORD_HASH);
        if (!ok) {
          log(`login failed ip=${req.ip}`);
          await sleep(failDelayMs);
          return renderLogin(req, res, 401, WRONG_PASSWORD_MESSAGE);
        }
        req.session.regenerate((err) => {
          if (err) return next(err);
          req.session.authed = true;
          req.session.csrf = newCsrfToken();
          req.session.save((saveErr) => {
            if (saveErr) return next(saveErr);
            log(`login ok ip=${req.ip}`);
            res.redirect(302, '/');
          });
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post('/logout', (req, res, next) => {
    req.session.destroy((err) => {
      if (err) return next(err);
      res.clearCookie('fin.sid');
      res.redirect(302, '/login');
    });
  });

  return router;
}
