import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { AuthRepo } from '../db/repo.js';
import { CURRENCIES, CURRENCY_NAMES, type Currency } from '../money.js';
import { isTimeZone, TIME_ZONES, timeZoneLabel } from '../months.js';

interface Deps {
  authRepo: AuthRepo;
  config: Config;
  log: (msg: string) => void;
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

/** GET/POST /settings: the signed-in person's own currency and time zone. */
export function settingsRouter({ authRepo, config, log }: Deps): Router {
  const router = Router();

  const render = (
    req: Request,
    res: Response,
    status: number,
    values: { currency: string; timeZone: string },
    opts: { saved?: boolean; error?: string } = {},
  ): void => {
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
      csrf: req.session.csrf ?? '',
    });
  };

  const current = (res: Response): { id: number; username: string; currency: string; timeZone: string } => {
    const u = res.locals['user'] as { id: number; username: string; currency: string | null; timeZone: string | null };
    return { id: u.id, username: u.username, currency: u.currency ?? config.CURRENCY, timeZone: u.timeZone ?? config.TZ };
  };

  router.get('/settings', (req, res) => {
    render(req, res, 200, current(res), { saved: req.query['saved'] === '1' });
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
    authRepo.setPreferences(user.id, parsed.data);
    log(`settings changed user=${user.username} currency=${parsed.data.currency} tz=${parsed.data.timeZone}`);
    res.redirect(303, '/settings?saved=1');
  });

  return router;
}
