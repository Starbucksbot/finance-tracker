import { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  CHOOSE_PASSWORD_PATH,
  hashPassword,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  newCsrfToken,
  TOO_MANY_MESSAGE,
  verifyPassword,
} from '../auth.js';
import type { AuthRepo } from '../db/repo.js';

interface Deps {
  authRepo: AuthRepo;
  log: (msg: string) => void;
  failDelayMs: number;
}

interface FieldErrors {
  current?: string;
  password?: string;
  confirm?: string;
  form?: string;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * GET/POST /password. Two cases:
 * - first sign-in with a temporary password: choose your own (the rest of the app is locked
 *   until then, see requireOwnPassword);
 * - any other time, from More: change it, after typing the current one.
 * Either way the new password signs this person out on every other device.
 */
export function passwordRouter({ authRepo, log, failDelayMs }: Deps): Router {
  const router = Router();

  const render = (req: Request, res: Response, status: number, errors: FieldErrors = {}, done = false): void => {
    const user = res.locals['user'] as { username: string; mustChangePassword: boolean };
    res.status(status).render('password', {
      title: user.mustChangePassword ? 'Choose your password' : 'Change password',
      tab: 'more',
      forced: user.mustChangePassword,
      errors,
      done,
      minLength: MIN_PASSWORD_LENGTH,
      maxLength: MAX_PASSWORD_LENGTH,
      csrf: req.session.csrf ?? '',
    });
  };

  router.get(CHOOSE_PASSWORD_PATH, (req, res) => {
    render(req, res, 200, {}, req.query['done'] === '1');
  });

  // Guessing someone's current password from their unlocked phone: 5 wrong tries per
  // signed-in session per 15 minutes. Only wrong current passwords count, not typos in the new
  // one. Keyed by session, not account: a new session needs the password, so guessing stays
  // capped, and a stolen session can't lock the owner out of changing it on their own phone.
  // The temporary-password case asks for no current password, so it isn't limited at all.
  const wrongCurrentLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.locals['wrongCurrent'] !== true,
    skip: (_req, res) => (res.locals['user'] as { mustChangePassword?: boolean }).mustChangePassword === true,
    keyGenerator: (req) => `session:${req.sessionID}`,
    handler: (req, res) => {
      log(`password change blocked (rate limit) user=${String((res.locals['user'] as { username: string }).username)} ip=${req.ip}`);
      render(req, res, 429, { form: TOO_MANY_MESSAGE });
    },
  });

  router.post(CHOOSE_PASSWORD_PATH, wrongCurrentLimiter, async (req, res, next) => {
    try {
      const signedIn = res.locals['user'] as { id: number };
      const user = authRepo.getUser(signedIn.id);
      if (!user) return res.redirect(302, '/login');
      const body = req.body as Record<string, unknown>;
      const { current, password, confirm } = body;

      // A temporary password was just typed on the login page; asking again adds nothing.
      if (!user.mustChangePassword && !(await verifyPassword(current, user.passwordHash))) {
        res.locals['wrongCurrent'] = true;
        log(`password change failed (wrong current password) user=${user.username} ip=${req.ip}`);
        await sleep(failDelayMs);
        return render(req, res, 401, { current: "That isn't your current password." });
      }
      if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
        return render(req, res, 400, {
          password: `Use ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`,
        });
      }
      if (confirm !== password) {
        return render(req, res, 400, { confirm: "The two new passwords don't match." });
      }
      if (await verifyPassword(password, user.passwordHash)) {
        return render(req, res, 400, {
          password: user.mustChangePassword
            ? 'Pick a different password from the temporary one.'
            : "That's the password you have now. Pick a new one.",
        });
      }

      const wasForced = user.mustChangePassword;
      // Clears the temporary flag and deletes every session of this person, this one included…
      if (!authRepo.changeOwnPassword(user.id, user.passwordHash, await hashPassword(password))) {
        // The account was reset or removed on the server while we hashed: theirs wins.
        log(`password change dropped (account changed meanwhile) user=${user.username} ip=${req.ip}`);
        return req.session.destroy((err) => {
          if (err) return next(err);
          res.clearCookie('fin.sid');
          res.redirect(303, '/login');
        });
      }
      // …so start a fresh one here: this device stays signed in, the others don't.
      req.session.regenerate((err) => {
        if (err) return next(err);
        req.session.userId = user.id;
        req.session.csrf = newCsrfToken();
        req.session.save((saveErr) => {
          if (saveErr) return next(saveErr);
          log(`password changed user=${user.username} ip=${req.ip}`);
          res.redirect(303, wasForced ? '/' : `${CHOOSE_PASSWORD_PATH}?done=1`);
        });
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
