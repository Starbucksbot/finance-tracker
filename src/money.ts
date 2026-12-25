export const MAX_CENTS = 10_000_000;

/** The most an account can hold or a balance can be set to: $1,000,000,000.00. */
export const MAX_BALANCE_CENTS = 100_000_000_000;

/**
 * The one amount rule (public/lib.js has the same rule for the split helper; a test keeps them
 * in step). A currency sign may come first or last. The last `.` or `,` followed by one or two
 * digits is the decimal mark. Anything before it is plain digits or groups of exactly three
 * digits, all split by the same mark (`,` `.` or a space) that isn't the decimal one:
 * "1.234,56", "1,234.56", "1 234,56", "1234,5", ",50". "1.234" alone is refused: it's a
 * thousand to someone using euros and a typo (three decimals) to someone using dollars.
 * "1,234" is a thousand in dollars, but refused for someone using euros (`currency` 'EUR'): they
 * write decimals with a comma, so "12,345" is as ambiguous to them as "1.234" is to everyone.
 * A grouped number never starts with a 0 group ("0,001", "000,500"); "0,50" is a plain decimal.
 */
function parseCents(input: string, opts: { allowZero: boolean; max: number; currency?: string | undefined }): number | null {
  const s = input
    .normalize('NFKC') // no-break and narrow spaces → plain spaces
    .trim()
    .replace(/^[$€]\s*/, '')
    .replace(/\s*[$€]$/, '')
    .replace(/\s+/g, ' ');
  if (s === '') return null;
  const dec = /^(.*?)([.,])(\d{1,2})$/.exec(s);
  let whole = dec ? (dec[1] ?? '') : s;
  const frac = dec ? (dec[3] ?? '') : '';
  if (dec && whole === '') whole = '0'; // ".50" typed on a phone keypad
  if (!/^\d+$/.test(whole)) {
    const g = /^\d{1,3}([., ])\d{3}(?:\1\d{3})*$/.exec(whole);
    if (!g) return null;
    const sep = g[1];
    if (dec && sep === dec[2]) return null; // "1.234.56"
    if (!dec && sep === '.' && whole.split('.').length === 2) return null; // "1.234": ambiguous
    if (!dec && sep === ',' && opts.currency === 'EUR' && whole.split(',').length === 2) return null; // "12,345" in euros
    if (whole.startsWith('0')) return null; // "0,001", "000,500": not a thousands group
    whole = whole.replace(/[., ]/g, '');
  }
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents < (opts.allowZero ? 0 : 1) || cents > opts.max) return null;
  return cents;
}

/**
 * Parse what a person types into integer cents. Accepts "12.50", "12,5", "1 234,56",
 * "1,234.56", "1.234,56", "$12", "12,50 €". Returns null for anything else (negative, zero, text,
 * 3 decimals, a lone "1.234", a lone "1,234" when `currency` is 'EUR', "0,001", too big).
 * `currency` is the person's own (ctx.prefs().currency); left out, "1,234" is a thousand.
 */
export const parseAmount = (input: string, currency?: string): number | null =>
  parseCents(input, { allowZero: false, max: MAX_CENTS, currency });

/** Like parseAmount, but for what an account holds: zero is fine, up to MAX_BALANCE_CENTS. */
export const parseBalance = (input: string, currency?: string): number | null =>
  parseCents(input, { allowZero: true, max: MAX_BALANCE_CENTS, currency });

/**
 * A yearly rate typed as a percent ("4.25", "4,25", "4.25 %") → basis points (425).
 * 0 to 100 %, at most two decimals. null for anything else.
 */
export function parseRate(input: string): number | null {
  const s = input.normalize('NFKC').trim().replace(/\s*%$/, '').replace(',', '.');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const [whole = '0', frac = ''] = s.split('.');
  const bp = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return bp <= 10_000 ? bp : null;
}

/** 425 → "4.25%". */
export const formatRate = (bp: number): string => `${(bp / 100).toFixed(2)}%`;

/** 425 → "4.25", 0 → "" — for a rate field. */
export const rateToInput = (bp: number): string => (bp > 0 ? (bp / 100).toFixed(2) : '');

/** Currencies a person can pick in Settings. Changing it relabels amounts; nothing is converted. */
export const CURRENCIES = ['USD', 'CAD', 'EUR'] as const;
export type Currency = (typeof CURRENCIES)[number];
export const CURRENCY_NAMES: Record<Currency, string> = {
  USD: 'US dollar',
  CAD: 'Canadian dollar',
  EUR: 'Euro',
};

const formatters = new Map<string, Intl.NumberFormat>();
const formatter = (currency: string): Intl.NumberFormat => {
  let f = formatters.get(currency);
  if (!f) {
    // narrowSymbol: "$12.50" for CAD too, not "CA$12.50"; the person knows their own currency.
    f = new Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' });
    formatters.set(currency, f);
  }
  return f;
};

/** "$1,234.50", "€1,234.50" — for display. */
export function formatCents(cents: number, currency = 'USD'): string {
  return formatter(currency).format(cents / 100);
}

/** "$", "€" — shown in front of amount fields. */
export const currencySymbol = (currency: string): string =>
  formatter(currency).formatToParts(0).find((p) => p.type === 'currency')?.value ?? currency;

/** "1234.50" — plain decimal for form fields and CSV. */
export function centsToInput(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
