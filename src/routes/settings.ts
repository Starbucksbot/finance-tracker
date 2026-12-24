import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prefsFor, type Config } from '../config.js';
import { signedInUser } from '../auth.js';
import type { AuthRepo, HouseholdRepo, NotifySettings, Repo } from '../db/repo.js';
import { CURRENCIES, CURRENCY_NAMES, type Currency } from '../money.js';
import { isTimeZone, TIME_ZONES, timeZoneLabel } from '../months.js';

interface Deps {
  authRepo: AuthRepo;
  /** The signed-in person's own data (their notification choices). */
  repo: Repo;
  config: Config;
  log: (msg: string) => void;
  /** Shared goals: a currency change that would mix currencies in one is refused. */
  household: HouseholdRepo;
}

/** Shown first in the picker: the zones people in the US, Canada and Europe actually use. */
const COMMON_ZONES = [
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles',
  'America/Anchorage', 'Pacific/Honolulu',
  'America/Toronto', 'America/Vancouver', 'America/Edmonton', 'America/Winnipeg', 'America/Regina',
  'America/Halifax', 'America/St_Johns',
  'Europe/London', 'Europe/Dublin', 'Europe/Lisbon', 'Europe/Paris', 'Europe/Berlin', 'Europe/Madrid',
  'Europe/Rome', 'Europe/Amsterdam', 'Europe/Brussels', 'Europe/Vienna', 'Europe/Warsaw', 'Europe/Athens',
  'Europe/Helsinki',
].filter((z) => TIME_ZONES.includes(z));

interface Option { value: string; label: string }
let zoneOptions: { common: Option[]; all: Option[] } | undefined;
/** Built once, on first use (about 400 zones). */
function zones(): { common: Option[]; all: Option[] } {
  zoneOptions ??= {
    common: COMMON_ZONES.map((z) => ({ value: z, label: timeZoneLabel(z) })),
    all: TIME_ZONES.map((z) => ({ value: z, label: z.replace(/_/g, ' ') })),
  };
  return zoneOptions;
}

const schema = z.object({
  currency: z.enum(CURRENCIES),
  timeZone: z.string().refine(isTimeZone),
});

const checkbox = z.literal('1').optional();
const notifySchema = z.object({
  remind: checkbox,
  remindHour: z.string().regex(/^\d{1,2}$/).transform(Number).refine((h) => h >= 0 && h <= 23),
  budget: checkbox,
  goals: checkbox,
  recap: checkbox,
  recurring: checkbox,
  due: checkbox,
});

const streakSchema = z.object({ share: checkbox });

/** "8 PM" for the reminder hour picker. */
const hourLabel = (h: number): string => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;
const HOURS: Option[] = Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: hourLabel(h) }));
/** Picked when the reminder is off (so turning it on has a sensible hour). */
const DEFAULT_REMIND_HOUR = 20;

/**
 * GET/POST /settings: the signed-in person's own currency and time zone.
 * POST /settings/notifications: which push notifications they want (the devices themselves are
 * turned on from the page's script, see routes/push.ts).
 */
export function settingsRouter({ authRepo, repo, config, log, household }: Deps): Router {
  const router = Router();

  const render = (
    req: Request,
    res: Response,
    status: number,
    values: { currency: string; timeZone: string },
    opts: { saved?: boolean; error?: string; notifySaved?: boolean; notifyError?: string; streakSaved?: boolean } = {},
  ): void => {
    const notify: NotifySettings = repo.notifySettings();
    const { common, all } = zones();
    // A server default outside the lists (say TZ=US/Eastern) still shows as selected.
    const extraZone = [...common, ...all].some((o) => o.value === values.timeZone)
      ? null
      : { value: values.timeZone, label: values.timeZone.replace(/_/g, ' ') };
    const currencies: Option[] = CURRENCIES.map((c: Currency) => ({ value: c, label: `${c} · ${CURRENCY_NAMES[c]}` }));
    if (!currencies.some((o) => o.value === values.currency)) {
      currencies.unshift({ value: values.currency, label: values.currency });
    }
    res.status(status).render('settings', {
      title: 'Settings',
      tab: 'more',
      currencies,
      common,
      all,
      extraZone,
      values,
      saved: opts.saved ?? false,
      error: opts.error,
      notify,
      hours: HOURS,
      remindHour: notify.remindHour ?? DEFAULT_REMIND_HOUR,
      notifySaved: opts.notifySaved ?? false,
      notifyError: opts.notifyError,
      shareStreak: repo.sharesStreak(),
      streakSaved: opts.streakSaved ?? false,
      csrf: req.session.csrf ?? '',
    });
  };

  const current = (res: Response): { id: number; username: string; currency: string; timeZone: string } => {
    const u = signedInUser(res);
    return { id: u.id, username: u.username, ...prefsFor(u, config) };
  };

  router.get('/settings', (req, res) => {
    render(req, res, 200, current(res), {
      saved: req.query['saved'] === '1',
      notifySaved: req.query['saved'] === 'notify',
      streakSaved: req.query['saved'] === 'streak',
    });
  });

  // "Show my streak to the others" (the household streak board on /progress).
  router.post('/settings/streak', (req, res) => {
    const user = current(res);
    const parsed = streakSchema.safeParse(req.body);
    if (!parsed.success) {
      render(req, res, 400, user, { error: "That didn't look right. Reload the page and try again." });
      return;
    }
    repo.setShareStreak(parsed.data.share === '1');
    log(`streak sharing changed user=${user.username} share=${parsed.data.share === '1' ? 'on' : 'off'}`);
    res.redirect(303, '/settings?saved=streak#streaks');
  });

  router.post('/settings', (req, res) => {
    const user = current(res);
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const values = {
        currency: typeof req.body?.currency === 'string' && (CURRENCIES as readonly string[]).includes(req.body.currency)
          ? (req.body.currency as string)
          : user.currency,
        timeZone: user.timeZone,
      };
      render(req, res, 400, values, { error: "That didn't look right. Pick a currency and a time zone from the lists." });
      return;
    }
    // Shared goals add balances up as they are: no one may sit in a goal with another currency.
    const clash = parsed.data.currency === user.currency ? [] : household.currencyClash(user.id, parsed.data.currency);
    if (clash.length > 0) {
      render(req, res, 400, { currency: user.currency, timeZone: parsed.data.timeZone }, {
        error: `You share ${clash.length === 1 ? `the goal “${clash[0]}”` : `${clash.length} goals`} with someone using ${user.currency}. Amounts are never converted, so leave ${clash.length === 1 ? 'it' : 'them'} first (Savings → Shared goals), then change the currency.`,
      });
      return;
    }
    authRepo.setPreferences(user.id, parsed.data);
    log(`settings changed user=${user.username} currency=${parsed.data.currency} tz=${parsed.data.timeZone}`);
    res.redirect(303, '/settings?saved=1');
  });

  router.post('/settings/notifications', (req, res) => {
    const user = current(res);
    const parsed = notifySchema.safeParse(req.body);
    if (!parsed.success) {
      render(req, res, 400, user, { notifyError: "That didn't look right. Pick an hour from the list." });
      return;
    }
    const d = parsed.data;
    repo.setNotifySettings({
      remindHour: d.remind === '1' ? d.remindHour : null,
      budget: d.budget === '1',
      goals: d.goals === '1',
      recap: d.recap === '1',
      recurring: d.recurring === '1',
      due: d.due === '1',
    });
    log(`notification settings changed user=${user.username}`);
    res.redirect(303, '/settings?saved=notify#notifications');
  });

  return router;
}
