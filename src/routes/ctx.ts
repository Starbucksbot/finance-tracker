import type { Request, Response } from 'express';
import type { Config, Prefs } from '../config.js';
import type { Repo } from '../db/repo.js';
import { formatCents } from '../money.js';
import { isMonth, todayIn, type Month } from '../months.js';

export type { Prefs } from '../config.js';

/** What every signed-in page needs: the person's data, and "today" in their time zone. */
export interface RouteCtx {
  config: Config;
  repo: Repo;
  /** Current time in ms (injectable for tests). */
  now: () => number;
  /** Today's date ('YYYY-MM-DD') in the person's time zone. */
  today(): string;
  /** This month ('YYYY-MM') in the person's time zone. */
  thisMonth(): Month;
  /** "$1,234.50" in the person's currency. */
  money(cents: number): string;
  /** `v` if it's a real 'YYYY-MM', else this month (a bad ?month= never errors). */
  monthOr(v: unknown): Month;
  /** The signed-in person's id (throws outside a signed-in request). */
  userId(): number;
  /** The signed-in person's own currency and time zone (the server's defaults filled in). */
  prefs(): Prefs;
}

export function makeRouteCtx(
  config: Config,
  repo: Repo,
  now: () => number,
  /** The current request's person; the server defaults when not given (tests). */
  prefs: () => Prefs & { id?: number } = () => ({ currency: config.CURRENCY, timeZone: config.TZ }),
): RouteCtx {
  const today = (): string => todayIn(prefs().timeZone, new Date(now()));
  const thisMonth = (): Month => today().slice(0, 7);
  return {
    config,
    repo,
    now,
    today,
    thisMonth,
    money: (cents) => formatCents(cents, prefs().currency),
    monthOr: (v) => (typeof v === 'string' && isMonth(v) ? v : thisMonth()),
    userId: () => {
      const id = prefs().id;
      if (id === undefined) throw new Error('no one is signed in');
      return id;
    },
    prefs: () => {
      const { currency, timeZone } = prefs();
      return { currency, timeZone };
    },
  };
}

/**
 * A path on this site to go back to after a form, or null. Only a plain local path is accepted
 * ("/budgets?month=2026-03"): not an absolute URL, not "//host" (protocol-relative), no
 * backslashes (browsers read "/\\host" as "//host"), no control characters or spaces. Never an
 * open redirect.
 */
export function safeBack(v: unknown): string | null {
  if (typeof v !== 'string' || v.length === 0 || v.length > 200) return null;
  if (!/^\/(?![/\\])[A-Za-z0-9\-._~/?=&%+]*$/.test(v)) return null;
  // Percent-decoding must not smuggle in a slash or backslash right after the first one.
  if (/^\/%(2f|5c)/i.test(v)) return null;
  return v;
}

export const isHtmx = (req: Request): boolean => req.get('HX-Request') === 'true';

/** The plain error page (it picks up the CSRF token and sign-in state from res.locals). */
export function renderError(res: Response, status: number, title: string, message: string): void {
  res.status(status).render('error', { title, message });
}

/** 404 for "that entry", "that category"… */
export const notFound = (res: Response, what: string): void =>
  renderError(res, 404, 'Not found', `We couldn't find that ${what}.`);

/**
 * Render a sheet body: a bare fragment for htmx, or a full page (progressive fallback) otherwise.
 */
export function renderSheet(
  req: Request,
  res: Response,
  partial: string,
  locals: Record<string, unknown>,
  status = 200,
): void {
  res.status(status);
  if (isHtmx(req)) {
    res.render(`partials/${partial}`, locals);
  } else {
    // the page has the tab bar: a sheet that names no tab gets More's
    res.render('sheet-page', { tab: 'more', ...locals, partial, title: locals['title'] ?? 'Money' });
  }
}

/** A sheet form didn't validate: show it again with its messages (400), inside the open sheet. */
export function sheetFail(req: Request, res: Response, partial: string, locals: Record<string, unknown>): void {
  if (isHtmx(req)) res.set({ 'HX-Retarget': '#sheet-body', 'HX-Reswap': 'innerHTML' });
  renderSheet(req, res, partial, locals, 400);
}

/**
 * A sheet form saved: htmx closes the sheet and swaps in the refreshed list (`view`); a plain
 * browser is sent to `url` (303, so a reload doesn't post again).
 */
export function sheetDone(
  req: Request,
  res: Response,
  done: { view: string; locals: Record<string, unknown>; url: string; replaceUrl?: boolean },
): void {
  if (!isHtmx(req)) {
    res.redirect(303, done.url);
    return;
  }
  res.set('HX-Trigger', 'closeSheet');
  if (done.replaceUrl) res.set('HX-Replace-Url', done.url);
  res.render(`partials/${done.view}`, done.locals);
}
