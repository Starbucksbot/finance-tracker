import { z } from 'zod';

const int = (min: number, max: number, def: number) =>
  z.coerce.number().int().min(min).max(max).default(def);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: int(1, 65535, 5070),
  DB_PATH: z.string().min(1).default('./data/finance.db'),
  BACKUP_DIR: z.string().min(1).default('./data/backups'),
  BACKUP_KEEP: int(1, 365, 30),
  BACKUP_HOUR_UTC: int(0, 23, 3),
  SESSION_SECRET: z.string().min(32, 'must be at least 32 characters'),
  SESSION_TTL_DAYS: int(1, 365, 30),
  CURRENCY: z.string().regex(/^[A-Z]{3}$/, 'must be a 3-letter ISO code').default('USD'),
  TZ: z.string().min(1).default('America/New_York'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join('\n')}`);
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: parsed.data.TZ });
  } catch {
    throw new Error(`Invalid configuration:\n  TZ: unknown time zone "${parsed.data.TZ}"`);
  }
  return parsed.data;
}

/** A person's own currency and time zone, with the server's defaults filled in. */
export interface Prefs {
  currency: string;
  timeZone: string;
}

/**
 * The one place a person's saved currency / time zone (null = not chosen) falls back to the
 * server's CURRENCY / TZ.
 */
export function prefsFor(
  person: { currency: string | null; timeZone: string | null },
  config: Pick<Config, 'CURRENCY' | 'TZ'>,
): Prefs {
  return { currency: person.currency ?? config.CURRENCY, timeZone: person.timeZone ?? config.TZ };
}
